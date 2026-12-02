/**
 * dsh-loopback-direct — 内置正向代理。
 *
 * 什么时候用：billion-context 没安装（或用户没装转发器）时，由本模块自己承担
 * 「本机模型出站这一跳」，替代转发器的第二跳分流职责。
 *
 * 只做两件事：
 *   1. 普通 HTTP 请求：按 pickUpstream() 判定直连或经上游，逐跳转发；
 *   2. CONNECT：建隧道，同样先判定。
 *
 * ★ 监听地址固定回环（由配置层强制），不对外网暴露。
 * ★ 每个请求写一行决策日志，格式与转发器的 [upstream-proxy] 行一致，
 *   这样 core.js 里现成的 readProxyDecisionForPort() 可以直接复用。
 */

import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'

import { appendDecision, isSocksProxy, pickUpstream, stripBrackets } from './proxy.js'

const HOP_BY_HOP = [
  'proxy-connection',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
]

function cleanHeaders (headers) {
  const out = {}
  for (const [key, value] of Object.entries(headers || {})) {
    if (value === undefined) continue
    if (HOP_BY_HOP.includes(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

/** SOCKS5 无认证握手 + CONNECT，返回已连通的 socket。 */
function socksConnect (proxyUrl, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl)
    const socket = net.connect(Number(proxy.port) || 1080, stripBrackets(proxy.hostname))
    const fail = (error) => { socket.destroy(); reject(error instanceof Error ? error : new Error(String(error))) }
    socket.setTimeout(timeoutMs, () => fail(new Error('socks-timeout')))
    socket.once('error', fail)
    socket.once('connect', () => {
      socket.removeListener('error', fail)
      socket.write(Buffer.from([0x05, 0x01, 0x00]))
      let stage = 'greeting'
      let buffer = Buffer.alloc(0)
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        if (stage === 'greeting') {
          if (buffer.length < 2) return
          if (buffer[0] !== 0x05) return fail(new Error('socks-version-mismatch'))
          if (buffer[1] !== 0x00) return fail(new Error('socks-auth-required'))
          buffer = buffer.subarray(2)
          stage = 'connect'
          const hostBuf = Buffer.from(host, 'utf8')
          const request = Buffer.concat([
            Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
            hostBuf,
            Buffer.from([(port >> 8) & 0xff, port & 0xff]),
          ])
          socket.write(request)
        }
        if (stage === 'connect') {
          if (buffer.length < 10) return
          if (buffer[1] !== 0x00) return fail(new Error('socks-connect-failed-' + buffer[1]))
          socket.removeListener('data', onData)
          socket.setTimeout(0)
          resolve(socket)
        }
      }
      socket.on('data', onData)
    })
  })
}

/** 连到目标（直连）或先连到上游代理再发 CONNECT（http/https 代理）。 */
function openTunnel (decision, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const done = (socket) => { socket.setTimeout(0); resolve(socket) }
    if (decision.direct) {
      const socket = net.connect(port, host)
      socket.setTimeout(timeoutMs, () => { socket.destroy(); reject(new Error('connect-timeout')) })
      socket.once('error', reject)
      socket.once('connect', () => done(socket))
      return
    }
    if (isSocksProxy(decision.proxy)) {
      socksConnect(decision.proxy, host, port, timeoutMs).then(done, reject)
      return
    }
    const proxy = new URL(decision.proxy)
    const socket = proxy.protocol === 'https:'
      ? tls.connect({ host: stripBrackets(proxy.hostname), port: Number(proxy.port) || 443, servername: stripBrackets(proxy.hostname) })
      : net.connect(Number(proxy.port) || 80, stripBrackets(proxy.hostname))
    socket.setTimeout(timeoutMs, () => { socket.destroy(); reject(new Error('proxy-timeout')) })
    socket.once('error', reject)
    socket.once(proxy.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
      socket.removeAllListeners('error')
      const auth = proxy.username
        ? 'Proxy-Authorization: Basic ' + Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password || '')).toString('base64') + '\r\n'
        : ''
      socket.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n' + auth + '\r\n')
      let buffer = Buffer.alloc(0)
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) return
        const head = buffer.subarray(0, end).toString('latin1')
        const status = Number((head.split('\r\n')[0] || '').split(' ')[1])
        socket.removeListener('data', onData)
        if (status !== 200) {
          socket.destroy()
          reject(new Error('proxy-connect-status-' + (status || 0)))
          return
        }
        done(socket)
      }
      socket.on('data', onData)
    })
  })
}

/**
 * 建一个正向代理实例。
 * @param {{config: object, logFile: string, timeoutMs?: number}} options
 * @returns {{server: import('node:http').Server, listen: Function, close: Function, port: Function}}
 */
export function createProxyServer (options) {
  const config = options.config
  const logFile = options.logFile
  const timeoutMs = options.timeoutMs ?? 20000
  let boundPort = 0
  const sockets = new Set()

  const track = (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    return socket
  }

  function handleRequest (req, res) {
    let url
    try { url = new URL(req.url) } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('absolute-form request target required')
      return
    }
    const isHttps = url.protocol === 'https:'
    const port = Number(url.port) || (isHttps ? 443 : 80)
    const host = stripBrackets(url.hostname)
    const decision = pickUpstream(url, config)
    appendDecision(logFile, host + ':' + port, decision)

    const headers = cleanHeaders(req.headers)
    headers.host = url.host
    const path = url.pathname + url.search

    let upstreamReq
    try {
      if (decision.direct) {
        const mod = isHttps ? https : http
        upstreamReq = mod.request({
          hostname: host,
          port,
          method: req.method,
          path,
          headers,
          ...(isHttps ? { servername: host } : {}),
        })
      } else if (isSocksProxy(decision.proxy)) {
        // SOCKS 上游：先握手拿到 socket，再把它交给 http.request 当连接用。
        let socket
        socksConnect(decision.proxy, host, port, timeoutMs).then((s) => { socket = track(s) }, () => {})
        upstreamReq = http.request({ hostname: host, port, method: req.method, path, headers, createConnection: () => socket })
      } else {
        const proxy = new URL(decision.proxy)
        upstreamReq = http.request({
          hostname: stripBrackets(proxy.hostname),
          port: Number(proxy.port) || 80,
          method: req.method,
          path: url.toString(),
          headers,
        })
      }
    } catch (error) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('proxy-error: ' + String(error && error.message ? error.message : error))
      return
    }

    upstreamReq.setTimeout(timeoutMs, () => upstreamReq.destroy(new Error('upstream-timeout')))
    upstreamReq.on('error', (error) => {
      if (res.headersSent) { res.destroy(); return }
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('proxy-error: ' + String(error && error.message ? error.message : error))
    })
    upstreamReq.on('response', (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, cleanHeaders(upstreamRes.headers))
      upstreamRes.pipe(res)
    })
    req.pipe(upstreamReq)
  }

  function handleConnect (req, clientSocket, head) {
    const target = String(req.url || '')
    const index = target.lastIndexOf(':')
    const host = index > 0 ? stripBrackets(target.slice(0, index)) : target
    const port = index > 0 ? Number(target.slice(index + 1)) : 443
    const decision = pickUpstream('https://' + target, config)
    appendDecision(logFile, host + ':' + port, decision)

    const fail = (error) => {
      try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch { /* ignore */ }
      clientSocket.destroy()
      if (options.onError) options.onError(error)
    }
    openTunnel(decision, host, port, timeoutMs).then((socket) => {
      track(socket)
      socket.on('error', () => { try { clientSocket.destroy() } catch { /* ignore */ } })
      clientSocket.on('error', () => socket.destroy())
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length) socket.write(head)
      socket.pipe(clientSocket)
      clientSocket.pipe(socket)
    }, fail)
  }

  const server = http.createServer(handleRequest)
  server.on('connect', handleConnect)
  server.on('connection', track)

  return {
    server,
    listen () {
      return new Promise((resolve, reject) => {
        const onError = (error) => { server.removeListener('listening', onListening); reject(error) }
        const onListening = () => {
          server.removeListener('error', onError)
          const address = server.address()
          boundPort = address && typeof address === 'object' ? address.port : 0
          resolve(boundPort)
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(config.port || 0, config.listenHost || '127.0.0.1')
      })
    },
    port () { return boundPort },
    close () {
      return new Promise((resolve) => {
        for (const socket of sockets) { try { socket.destroy() } catch { /* ignore */ } }
        sockets.clear()
        try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections() } catch { /* ignore */ }
        server.close(() => resolve())
      })
    },
  }
}
