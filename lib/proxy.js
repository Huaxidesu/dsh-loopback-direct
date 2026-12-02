/**
 * dsh-loopback-direct — 内置代理的配置与分流判定。
 *
 * 职责边界：只做「这份请求该直连还是该经上游代理」的判定，不碰网络。
 * 判定顺序与 billion-context 的 resolveProxyDecision() 对齐：
 *   1. 目标是回环地址   -> 永远直连（本插件存在的理由，优先级最高）
 *   2. 命中分流直连规则 -> 直连
 *   3. 配了上游代理     -> 经上游
 *   4. 都没配           -> 直连
 *
 * ★ 回环判定复用 core.js 的 isLoopbackHost，与打补丁注入的那一行正则同源，
 *   避免「补丁版直连、内置版走代理」这种两条路径不一致的情况。
 */

import fs from 'node:fs'
import path from 'node:path'

import { isLoopbackHost, stateDir } from './core.js'

export const CONFIG_FILE_NAME = 'dsh-loopback-direct-proxy.json'
export const PROXY_LOG_NAME = 'proxy.log'

/** 内置代理的默认配置：默认不接管，装好插件不会改变任何网络行为。 */
export const DEFAULT_CONFIG = {
  enabled: false,
  upstream: '',
  bypass: [],
  port: 0,
  listenHost: '127.0.0.1',
}

const UPSTREAM_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'])
const SOCKS_PROTOCOLS = new Set(['socks5:', 'socks5h:', 'socks:'])

export function configFile (env = process.env) {
  return path.join(stateDir(env), CONFIG_FILE_NAME)
}

export function proxyLogFile (env = process.env) {
  return path.join(stateDir(env), PROXY_LOG_NAME)
}

/** URL.hostname 对 IPv6 带方括号，socket / net.connect 需要去掉。 */
export function stripBrackets (host) {
  if (typeof host !== 'string') return ''
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

export function isSocksProxy (proxyUrl) {
  try { return SOCKS_PROTOCOLS.has(new URL(proxyUrl).protocol) } catch { return false }
}

/** 校验上游代理地址，返回 { ok, value, error }。 */
export function validateUpstream (raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' }
  if (typeof raw !== 'string') return { ok: false, value: '', error: 'upstream-must-be-string' }
  const text = raw.trim()
  if (!text) return { ok: true, value: '' }
  let url
  try { url = new URL(text) } catch { return { ok: false, value: '', error: 'upstream-not-a-url' } }
  if (!UPSTREAM_PROTOCOLS.has(url.protocol)) return { ok: false, value: '', error: 'upstream-protocol-unsupported' }
  if (!url.hostname) return { ok: false, value: '', error: 'upstream-host-missing' }
  if (url.port && !/^\d{1,5}$/.test(url.port)) return { ok: false, value: '', error: 'upstream-port-invalid' }
  return { ok: true, value: text }
}

/** 归一化上游地址（非法值一律当「未配置」，不让坏配置影响判定）。 */
export function normalizeUpstream (raw) {
  return validateUpstream(raw).value
}

/** 回显给 UI / 日志时去掉 userinfo，避免把代理口令写进状态页。 */
export function redactUpstream (raw) {
  const value = normalizeUpstream(raw)
  if (!value) return ''
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    return url.toString().replace(/\/+$/, '')
  } catch { return '' }
}

/** 监听地址只允许回环：这是硬约束，不提供关闭开关。 */
export function normalizeListenHost (raw) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return DEFAULT_CONFIG.listenHost
  const bare = stripBrackets(text)
  return isLoopbackHost(text) || bare === 'localhost' ? text : DEFAULT_CONFIG.listenHost
}

export function normalizePort (raw) {
  if (raw === undefined || raw === null || raw === '') return 0
  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isInteger(value) || value < 0 || value > 65535) return 0
  return value
}

/** 规则去重 + 去空白，保持用户输入顺序（先匹配先生效）。 */
export function normalizeBypass (raw) {
  if (raw === undefined || raw === null) return []
  const list = Array.isArray(raw) ? raw : String(raw).split(/[\n,]/)
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (!text || text.startsWith('#')) continue
    if (!out.includes(text)) out.push(text)
  }
  return out
}

/**
 * 归一化整份配置，并收集所有被纠正的字段（给 UI 提示，不静默吞掉用户输入）。
 * @returns {{config: object, problems: string[]}}
 */
export function normalizeConfig (raw) {
  const problems = []
  const source = raw && typeof raw === 'object' ? raw : {}
  const upstream = validateUpstream(source.upstream)
  if (!upstream.ok) problems.push(upstream.error)
  const listenHost = normalizeListenHost(source.listenHost)
  if (typeof source.listenHost === 'string' && source.listenHost.trim() && listenHost !== source.listenHost.trim()) {
    problems.push('listen-host-must-be-loopback')
  }
  const port = normalizePort(source.port)
  if (source.port !== undefined && source.port !== null && source.port !== '' && port !== Number(source.port)) {
    problems.push('port-out-of-range')
  }
  return {
    config: {
      enabled: source.enabled === true,
      upstream: upstream.value,
      bypass: normalizeBypass(source.bypass),
      port,
      listenHost,
    },
    problems,
  }
}

/** 读配置。文件不存在 / 损坏都回落到默认值，不抛异常。 */
export function readProxyConfig (env = process.env) {
  const file = configFile(env)
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch { return { config: { ...DEFAULT_CONFIG, bypass: [] }, file, exists: false } }
  let parsed
  try { parsed = JSON.parse(raw) } catch {
    return { config: { ...DEFAULT_CONFIG, bypass: [] }, file, exists: true, configError: 'config-json-invalid' }
  }
  const { config, problems } = normalizeConfig(parsed)
  return { config, file, exists: true, problems, configError: undefined }
}

/** 合并写配置（patch 语义：只覆盖传入的字段）。 */
export function writeProxyConfig (patch, env = process.env) {
  const current = readProxyConfig(env)
  const merged = { ...current.config, ...(patch && typeof patch === 'object' ? patch : {}) }
  const { config, problems } = normalizeConfig(merged)
  const file = configFile(env)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
    return { ok: true, config, file, problems }
  } catch (error) {
    return { ok: false, config, file, problems, error: String(error && error.message ? error.message : error) }
  }
}

/* ---------- 分流判定 ---------- */

function parseIPv4 (host) {
  if (typeof host !== 'string') return undefined
  const parts = host.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const n = Number(part)
    if (n > 255) return undefined
    value = value * 256 + n
  }
  return value >>> 0
}

/** CIDR 匹配（只支持 IPv4，规则形如 10.0.0.0/8）。 */
export function matchesCidr (host, rule) {
  const slash = rule.lastIndexOf('/')
  if (slash <= 0) return false
  const base = parseIPv4(rule.slice(0, slash).trim())
  const target = parseIPv4(stripBrackets(host))
  const bits = Number(rule.slice(slash + 1).trim())
  if (base === undefined || target === undefined) return false
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false
  if (bits === 0) return true
  const mask = bits === 32 ? 0xffffffff : ((0xffffffff << (32 - bits)) >>> 0)
  return ((base & mask) >>> 0) === ((target & mask) >>> 0)
}

/**
 * 单条规则是否命中主机名。支持三种写法：
 *   精确名      example.com
 *   通配后缀    *.example.com（含 example.com 本身）
 *   网段        10.0.0.0/8
 */
export function matchesHostRule (hostname, rule) {
  if (typeof hostname !== 'string' || !hostname) return false
  if (typeof rule !== 'string') return false
  const host = stripBrackets(hostname).toLowerCase()
  const text = rule.trim().toLowerCase()
  if (!text || text.startsWith('#')) return false
  if (text.includes('/')) return matchesCidr(host, text)
  const bare = text.startsWith('.') ? text.slice(1) : text
  if (bare.startsWith('*.')) {
    const suffix = bare.slice(1)
    return host === suffix.slice(1) || host.endsWith(suffix)
  }
  if (bare.includes('*')) {
    const pattern = bare.replace(/[.+?^$\{\}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^.]*')
    try { return new RegExp('^' + pattern + '$').test(host) } catch { return false }
  }
  return host === bare
}

/**
 * 是否直连。回环永远直连，且不受 bypass 配置影响。
 * @returns {{direct:boolean, reason:string, rule?:string}}
 */
export function shouldBypass (hostname, config) {
  if (isLoopbackHost(hostname)) return { direct: true, reason: 'loopback' }
  const rules = Array.isArray(config && config.bypass) ? config.bypass : []
  for (const rule of rules) {
    if (matchesHostRule(hostname, rule)) return { direct: true, reason: 'bypass', rule }
  }
  return { direct: false, reason: 'no-rule' }
}

/**
 * 等价于 billion-context 的 resolveProxyDecision()：给一个目标，返回直连还是经上游。
 * @returns {{direct:boolean, source:string, proxy?:string, rule?:string}}
 */
export function pickUpstream (target, config) {
  let hostname = ''
  if (typeof target === 'string') {
    try { hostname = new URL(target).hostname } catch { hostname = '' }
  } else if (target && typeof target === 'object') {
    hostname = typeof target.hostname === 'string' ? target.hostname : ''
  }
  const verdict = shouldBypass(hostname, config)
  if (verdict.direct) {
    return { direct: true, source: verdict.reason === 'loopback' ? 'loopback-direct' : 'bypass', rule: verdict.rule }
  }
  const upstream = normalizeUpstream(config && config.upstream)
  if (!upstream) return { direct: true, source: 'direct' }
  return { direct: false, source: 'upstream', proxy: upstream }
}

/* ---------- 决策日志（格式与转发器的 [upstream-proxy] 行兼容） ---------- */

/** 组装一行决策日志，供 core.js 的 parseProxyDecisionLine 直接解析。 */
export function formatDecisionLine (hostWithPort, decision) {
  const via = decision && decision.direct === true ? 'direct' : 'via ' + redactUpstream(decision && decision.proxy)
  const source = (decision && decision.source) || 'direct'
  return '[upstream-proxy] ' + hostWithPort + ' ' + via + ' (source=' + source + ')'
}

/** 追加一行决策日志；写失败不影响请求处理。 */
export function appendDecision (logFile, hostWithPort, decision) {
  const line = formatDecisionLine(hostWithPort, decision)
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true })
    fs.appendFileSync(logFile, line + '\n')
  } catch { /* 日志不是关键路径 */ }
  return line
}
