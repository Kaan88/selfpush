// A small WebSocket server side (RFC 6455): enough for the relay, whose clients only send "ping" and
// receive JSON text messages. Text frames, fragmentation, ping/pong and close; no extensions.
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_MESSAGE = 64 * 1024;

export interface ServerSocket {
  send(text: string): void;
  close(code: number, reason: string): void;
  /** Called once when the connection ends, however it ends. */
  onClose?: () => void;
}

function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.alloc(2) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (n < 126) head[1] = n;
  else if (n < 65536) { head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}

/** Refuses an upgrade with a plain HTTP status. */
export function refuse(socket: Duplex, status: number, text: string) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** Completes the handshake and returns the socket. `protocol` is echoed as the chosen subprotocol. */
export function accept(req: IncomingMessage, socket: Duplex, head: Buffer, protocol: string): ServerSocket {
  const key = req.headers["sec-websocket-key"];
  const accepted = createHash("sha1").update(`${key}${GUID}`).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accepted}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`,
  );
  let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentOp = 0;
  let closing = false;
  let ended = false;

  const ws: ServerSocket = {
    send(text) {
      if (!closing && !socket.destroyed) socket.write(frame(0x1, Buffer.from(text)));
    },
    close(code, reason) {
      if (closing) return;
      closing = true;
      const body = Buffer.alloc(2 + Buffer.byteLength(reason));
      body.writeUInt16BE(code, 0);
      body.write(reason, 2);
      if (!socket.destroyed) socket.write(frame(0x8, body));
      // Wait briefly for the client's close frame, then end the connection either way.
      setTimeout(() => socket.destroy(), 1000).unref();
    },
  };
  const finish = () => {
    if (ended) return;
    ended = true;
    ws.onClose?.();
  };
  const onMessage = (opcode: number, data: Buffer) => {
    if (opcode === 0x1 && data.toString() === "ping") ws.send("pong"); // same as the Durable Object's auto-response
  };

  const parse = () => {
    while (buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) { ws.close(1009, "message too big"); return; }
        len = Number(big); off = 10;
      }
      if (!masked) { ws.close(1002, "client frames must be masked"); return; }
      if (len > MAX_MESSAGE) { ws.close(1009, "message too big"); return; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const data = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);

      if (opcode === 0x8) { // close: answer with the same code, then end
        const code = data.length >= 2 ? data.readUInt16BE(0) : 1000;
        if (!closing) { closing = true; if (!socket.destroyed) socket.write(frame(0x8, code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? data.subarray(0, 2) : Buffer.alloc(0))); }
        socket.end();
        return;
      }
      if (opcode === 0x9) { if (!socket.destroyed) socket.write(frame(0xa, data)); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x0) {
        fragments.push(data);
        if (fragments.reduce((n, b) => n + b.length, 0) > MAX_MESSAGE) { ws.close(1009, "message too big"); return; }
        if (fin) { onMessage(fragmentOp, Buffer.concat(fragments)); fragments = []; }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) onMessage(opcode, data);
        else { fragmentOp = opcode; fragments = [data]; }
        continue;
      }
      ws.close(1002, "unknown opcode");
      return;
    }
  };

  socket.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    parse();
  });
  socket.on("close", finish);
  socket.on("end", finish);
  socket.on("error", () => { socket.destroy(); finish(); });
  if (buf.length) setImmediate(parse);
  return ws;
}
