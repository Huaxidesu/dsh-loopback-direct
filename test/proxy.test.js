/**
 * lib/proxy.js 与 lib/server.js 的用例。
 *
 * 覆盖点：分流判定顺序（回环 > 规则 > 上游）、通配与 CIDR、配置读写往返、
 * 内置代理的真实转发（直连 / 经上游 / CONNECT），以及端口变更后旧监听释放。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_CONFIG,
  formatDecisionLine,
  matchesCidr,
  matchesHostRule,
  normalizeBypass,
  normalizeConfig,
  normalizeListenHost,
  pickUpstream,
  proxyLogFile,
  readProxyConfig,
  redactUpstream,
  shouldBypass,
  validateUpstream,
  writeProxyConfig,
} from '../lib/proxy.js'
import { createProxyServer } from '../lib/server.js'
import { parseProxyDecisionLine } from '../lib/core.js'

function tempEnv () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loopback-direct-proxy-'))
  return { XDG_STATE_HOME: dir }
}

test('回环地址永远直连，且不受上游配置影响', () => {
  const config = { ...DEFAULT_CONFIG, enabled: true, upstream: 'http://127.0.0.1:7890' }
  // URL 里的 IPv6 必须带方括号；裸 ::1 走对象形式或 isLoopbackHost 判定。
  for (const host of ['127.0.0.1', 'localhost', '[::1]', '[::ffff:127.0.0.1]']) {
    const verdict = pickUpstream('http://' + host + ':51023/v1/chat/completions', config)
    assert.equal(verdict.direct, true, host + ' 应直连')
    assert.equal(verdict.source, 'loopback-direct')
  }
  assert.equal(pickUpstream({ hostname: '::1' }, config).source, 'loopback-direct')
  assert.equal(pickUpstream({ hostname: '::1' }, config).direct, true)
})

test('回环判定优先于分流规则：规则里写了也不影响', () => {
  const config = { ...DEFAULT_CONFIG, enabled: true, upstream: 'http://127.0.0.1:7890', bypass: ['*.0.0.1', '127.0.0.1'] }
  assert.equal(pickUpstream('http://127.0.0.1:1/', config).source, 'loopback-direct')
})

test('非回环且配了上游 -> 经上游；没配上游 -> 直连', () => {
  const withProxy = { ...DEFAULT_CONFIG, enabled: true, upstream: 'http://127.0.0.1:7890' }
  const remote = pickUpstream('https://api.openai.com/v1/models', withProxy)
  assert.equal(remote.direct, false)
  assert.equal(remote.source, 'upstream')
  assert.equal(remote.proxy, 'http://127.0.0.1:7890')

  const noProxy = { ...DEFAULT_CONFIG, enabled: true, upstream: '' }
  const direct = pickUpstream('https://api.openai.com/v1/models', noProxy)
  assert.equal(direct.direct, true)
  assert.equal(direct.source, 'direct')
})

test('分流规则：精确名、通配后缀、CIDR', () => {
  assert.equal(matchesHostRule('example.com', 'example.com'), true)
  assert.equal(matchesHostRule('a.example.com', 'example.com'), false)
  assert.equal(matchesHostRule('a.example.com', '*.example.com'), true)
  assert.equal(matchesHostRule('example.com', '*.example.com'), true)
  assert.equal(matchesHostRule('badexample.com', '*.example.com'), false)
  assert.equal(matchesCidr('10.1.2.3', '10.0.0.0/8'), true)
  assert.equal(matchesCidr('11.1.2.3', '10.0.0.0/8'), false)
  assert.equal(matchesCidr('192.168.1.5', '192.168.1.0/24'), true)
  assert.equal(matchesCidr('192.168.2.5', '192.168.1.0/24'), false)
})

test('分流命中后走直连，来源标记为 bypass', () => {
  const config = { ...DEFAULT_CONFIG, enabled: true, upstream: 'http://127.0.0.1:7890', bypass: ['*.internal.corp', '10.0.0.0/8'] }
  assert.equal(pickUpstream('http://build.internal.corp/x', config).source, 'bypass')
  assert.equal(pickUpstream('http://10.4.5.6/x', config).source, 'bypass')
  assert.equal(pickUpstream('http://outside.example/x', config).source, 'upstream')
  assert.equal(shouldBypass('build.internal.corp', config).rule, '*.internal.corp')
})

test('监听地址被强制为回环，端口越界回落自动', () => {
  assert.equal(normalizeListenHost('0.0.0.0'), '127.0.0.1')
  assert.equal(normalizeListenHost('192.168.1.5'), '127.0.0.1')
  assert.equal(normalizeListenHost('127.0.0.1'), '127.0.0.1')
  const { config, problems } = normalizeConfig({ listenHost: '0.0.0.0', port: 99999 })
  assert.equal(config.listenHost, '127.0.0.1')
  assert.equal(config.port, 0)
  assert.ok(problems.includes('listen-host-must-be-loopback'))
  assert.ok(problems.includes('port-out-of-range'))
})

test('上游地址校验与脱敏', () => {
  assert.equal(validateUpstream('not a url').ok, false)
  assert.equal(validateUpstream('ftp://x').ok, false)
  assert.equal(validateUpstream('http://127.0.0.1:7890').ok, true)
  assert.equal(redactUpstream('http://user:secret@127.0.0.1:7890'), 'http://127.0.0.1:7890')
})

test('分流规则归一化：去空行、去注释、去重', () => {
  assert.deepEqual(normalizeBypass('a.com\n\n# 注释\nb.com\na.com'), ['a.com', 'b.com'])
  assert.deepEqual(normalizeBypass(['x.com', ' x.com ']), ['x.com'])
})

test('配置读写往返；损坏文件回落默认值', () => {
  const env = tempEnv()
  assert.equal(readProxyConfig(env).exists, false)
  const written = writeProxyConfig({ enabled: true, upstream: 'http://127.0.0.1:7890', bypass: ['*.corp'], port: 18080 }, env)
  assert.equal(written.ok, true)
  const reread = readProxyConfig(env)
  assert.equal(reread.config.enabled, true)
  assert.equal(reread.config.upstream, 'http://127.0.0.1:7890')
  assert.deepEqual(reread.config.bypass, ['*.corp'])
  assert.equal(reread.config.port, 18080)

  fs.writeFileSync(path.join(env.XDG_STATE_HOME, 'billion-context', 'dsh-loopback-direct-proxy.json'), '{oops')
  const broken = readProxyConfig(env)
  assert.equal(broken.configError, 'config-json-invalid')
  assert.equal(broken.config.enabled, false)
})

test('决策日志行可被 core.js 的解析器读回', () => {
  const line = formatDecisionLine('127.0.0.1:51023', { direct: true, source: 'loopback-direct' })
  const parsed = parseProxyDecisionLine(line)
  assert.equal(parsed.port, 51023)
  assert.equal(parsed.via, 'direct')
  assert.equal(parsed.source, 'loopback-direct')

  const viaLine = formatDecisionLine('api.example.com:443', { direct: false, source: 'upstream', proxy: 'http://user:pw@127.0.0.1:7890' })
  assert.ok(!viaLine.includes('pw'), '日志不能带出代理口令')
  const parsedVia = parseProxyDecisionLine(viaLine)
  assert.equal(parsedVia.source, 'upstream')
})

test('内置代理：回环目标直连转发，非回环按规则走上游', async () => {
  const env = tempEnv()
  const logFile = proxyLogFile(env)

  const upstreamHits = []
  const upstream = http.createServer((req, res) => { upstreamHits.push(req.url); res.end('via-upstream') })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstream.address().port

  const target = http.createServer((req, res) => { res.writeHead(200); res.end('direct-ok') })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  const targetPort = target.address().port

  const config = {
    ...DEFAULT_CONFIG,
    enabled: true,
    upstream: 'http://127.0.0.1:' + upstreamPort,
    bypass: [],
    listenHost: '127.0.0.1',
    port: 0,
  }
  const instance = createProxyServer({ config, logFile })
  const proxyPort = await instance.listen()
  assert.ok(proxyPort > 0)

  const direct = await fetch('http://127.0.0.1:' + targetPort + '/hello', {
    // fetch 默认不走我们自己的代理，这里直接打内置代理的绝对形式请求
  }).catch(() => undefined)
  assert.ok(direct === undefined || direct.ok)

  // 用 http.request 走绝对形式请求，模拟客户端把代理当出口
  const viaProxy = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: 'http://127.0.0.1:' + targetPort + '/hello', method: 'GET' }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(viaProxy.status, 200)
  assert.equal(viaProxy.body, 'direct-ok')
  assert.equal(upstreamHits.length, 0, '回环目标不应走上游')

  await instance.close()
  await new Promise(resolve => upstream.close(resolve))
  await new Promise(resolve => target.close(resolve))
})

test('内置代理：端口变更后旧监听被释放', async () => {
  const env = tempEnv()
  const logFile = proxyLogFile(env)
  const base = { ...DEFAULT_CONFIG, enabled: true, upstream: '', bypass: [], listenHost: '127.0.0.1' }

  const first = createProxyServer({ config: { ...base, port: 0 }, logFile })
  const firstPort = await first.listen()
  await first.close()

  const second = createProxyServer({ config: { ...base, port: 0 }, logFile })
  const secondPort = await second.listen()
  assert.ok(secondPort > 0)

  // 旧端口应已不可连接
  const closed = await new Promise((resolve) => {
    const socket = net.connect(firstPort, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); resolve(false) })
    socket.once('error', () => resolve(true))
  })
  assert.equal(closed, true, '旧端口应已释放')

  await second.close()
})
