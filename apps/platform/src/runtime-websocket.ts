import type { Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { productionNetwork } from './production-network.ts'
import { runtimeTokenMatches } from './runtime-routing.ts'

export function runtimeUpgradeAllowed(headers: Record<string, string | string[] | undefined>) {
  return (
    productionNetwork.OPENSTEAD_SERVICE_ROLE !== 'runtime' ||
    runtimeTokenMatches(
      typeof headers['x-openstead-runtime-token'] === 'string'
        ? headers['x-openstead-runtime-token']
        : undefined,
      productionNetwork.OPENSTEAD_RUNTIME_TOKEN
    )
  )
}

export function attachRemoteRuntimeUpgrades(server: Server, settings = productionNetwork) {
  const clients = new WebSocketServer({ noServer: true, maxPayload: 1048576 })
  server.on('close', () => clients.close())
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy())
    const incoming = new URL(request.url ?? '/', 'http://localhost')
    if (!/^\/project\/[a-f0-9]{20}\/realtime\/v1\/websocket$/.test(incoming.pathname)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      return
    }
    const target = new URL(settings.OPENSTEAD_RUNTIME_ORIGIN!)
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:'
    target.pathname = incoming.pathname
    target.search = incoming.search
    const headers: Record<string, string> = {
      'x-openstead-runtime-token': settings.OPENSTEAD_RUNTIME_TOKEN!,
    }
    for (const name of ['authorization', 'apikey', 'origin', 'x-client-info']) {
      const value = request.headers[name]
      if (typeof value === 'string') headers[name] = value
    }
    const upstream = new WebSocket(target, {
      headers,
      maxPayload: 1048576,
      handshakeTimeout: 10000,
      followRedirects: false,
    })
    let client: WebSocket | undefined
    const disconnect = () => {
      upstream.terminate()
      client?.terminate()
      if (!client) socket.destroy()
    }
    socket.once('close', () => upstream.terminate())
    upstream.once('error', disconnect)
    upstream.once('unexpected-response', (_req, response) => {
      response.resume()
      disconnect()
    })
    upstream.once('open', () => {
      if (socket.destroyed) return upstream.terminate()
      clients.handleUpgrade(request, socket, head, (connected) => {
        client = connected
        connected.on('message', (data, binary) => {
          if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 1048576)
            return disconnect()
          upstream.send(data, { binary })
        })
        upstream.on('message', (data, binary) => {
          if (connected.readyState !== WebSocket.OPEN || connected.bufferedAmount > 1048576)
            return disconnect()
          connected.send(data, { binary })
        })
        connected.once('error', disconnect)
        connected.once('close', () => upstream.close())
        upstream.once('close', () => connected.close())
      })
    })
  })
}
