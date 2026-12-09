// Loaded before the isolated Pi CLI. Only the audit's loopback capture port is permitted.
import net from 'node:net';
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = typeof first === 'object' && first !== null ? first : { port: first, host: args[1] };
  if (options.host !== '127.0.0.1' || String(options.port) !== process.env.AUDIT_CAPTURE_PORT) {
    throw new Error(`Request audit blocked network connection to ${String(options.host)}:${String(options.port)}`);
  }
  return connect.apply(this, args);
};
