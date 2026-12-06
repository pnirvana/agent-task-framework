// A small PostgreSQL client for ATF's team storage (docs/team-plans.md, Storage): only what
// the sync process needs, with Node's built-ins (ATF has no dependencies; npm registries at
// work may not carry ours). The frontend/backend protocol v3:
//
//   TLS (SSLRequest), then the login: a password in plain text over TLS (what Azure asks
//   for an Entra user: the access token is the password), MD5, or SCRAM-SHA-256
//   one statement at a time with parameters (extended protocol: Parse, Bind, Describe,
//   Execute, Sync), results in text format; json/jsonb, integers and booleans parsed
//   LISTEN: notifications to `onNotify(channel, payload)`
//
// One connection, queries queued; an error answers its query and the connection goes on;
// a dropped connection fails what is pending and calls `onClose(err)`. No pooling: a
// devpod's sync process holds one connection per server.
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const PROTOCOL = 196608; // 3.0
const SSL_REQUEST = 80877103;

const TYPES = {
  16: (v) => v === 't', // bool
  17: (v) => Buffer.from(v.startsWith('\\x') ? v.slice(2) : v, 'hex'), // bytea (hex output)
  20: (v) => Number(v), // int8 (event numbers stay far below 2^53)
  21: (v) => Number(v),
  23: (v) => Number(v),
  700: (v) => Number(v),
  701: (v) => Number(v),
  114: (v) => JSON.parse(v), // json
  3802: (v) => JSON.parse(v), // jsonb
};

/** A message: type byte, then int32 length (itself included), then `body`. */
function msg(type, body = Buffer.alloc(0)) {
  const head = Buffer.alloc(type ? 5 : 4);
  if (type) {
    head.write(type, 0, 'latin1');
    head.writeInt32BE(body.length + 4, 1);
  } else head.writeInt32BE(body.length + 4, 0);
  return Buffer.concat([head, body]);
}
const cstr = (s) => Buffer.from(String(s) + '\0', 'utf8');
const i16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const i32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};

/** Reads a message body field by field. */
class Reader {
  constructor(buf) {
    this.b = buf;
    this.o = 0;
  }
  i16() {
    const v = this.b.readInt16BE(this.o);
    this.o += 2;
    return v;
  }
  i32() {
    const v = this.b.readInt32BE(this.o);
    this.o += 4;
    return v;
  }
  cstr() {
    const end = this.b.indexOf(0, this.o);
    const s = this.b.toString('utf8', this.o, end);
    this.o = end + 1;
    return s;
  }
  bytes(n) {
    const v = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return v;
  }
  rest() {
    return this.b.subarray(this.o);
  }
}

/** A server error: its fields (S severity, C code, M message, D detail, H hint). */
export class PgError extends Error {
  constructor(fields) {
    super(fields.M || 'postgres error');
    this.code = fields.C;
    this.severity = fields.S;
    this.detail = fields.D;
    this.hint = fields.H;
  }
}
function errorFields(body) {
  const r = new Reader(body);
  const f = {};
  while (r.o < body.length) {
    const k = String.fromCharCode(body[r.o++]);
    if (k === '\0') break;
    f[k] = r.cstr();
  }
  return f;
}

/** SCRAM-SHA-256 (RFC 7677), as Postgres does it: the user name is the startup one. */
function scram(password) {
  const nonce = crypto.randomBytes(18).toString('base64');
  const firstBare = `n=,r=${nonce}`;
  let expectServer = null;
  return {
    first: Buffer.from('n,,' + firstBare),
    final(serverFirst) {
      const a = Object.fromEntries(serverFirst.split(',').map((kv) => [kv[0], kv.slice(2)]));
      if (!a.r?.startsWith(nonce)) throw new Error('SCRAM: the server nonce does not extend ours');
      const salted = crypto.pbkdf2Sync(String(password).normalize('NFKC'), Buffer.from(a.s, 'base64'), Number(a.i), 32, 'sha256');
      const hmac = (key, s) => crypto.createHmac('sha256', key).update(s).digest();
      const clientKey = hmac(salted, 'Client Key');
      const stored = crypto.createHash('sha256').update(clientKey).digest();
      const without = `c=biws,r=${a.r}`;
      const auth = `${firstBare},${serverFirst},${without}`;
      const sig = hmac(stored, auth);
      const proof = Buffer.from(clientKey.map((x, i) => x ^ sig[i]));
      expectServer = hmac(hmac(salted, 'Server Key'), auth).toString('base64');
      return Buffer.from(`${without},p=${proof.toString('base64')}`);
    },
    verify(serverFinal) {
      const v = serverFinal.split(',').find((x) => x.startsWith('v='))?.slice(2);
      if (v !== expectServer) throw new Error('SCRAM: the server could not prove it knows the password');
    },
  };
}

/**
 * Connect: {host, port = 5432, user, database, password (a string: a token is one),
 * ssl: 'disable' | 'require' (TLS, the certificate not checked) | 'verify-full' (the
 * default; localhost: 'disable'), ca, timeoutMs, onNotify(channel, payload), onClose(err)}.
 * Resolves to {query(text, params) -> {rows, command}, listen(channel), close(), pid}.
 */
export function connect(opts) {
  const { host = 'localhost', port = 5432, user, database = user, password = '', timeoutMs = 10_000, onNotify = () => {}, onClose = () => {} } = opts;
  const local = ['localhost', '127.0.0.1', '::1'].includes(host) || String(host).startsWith('/');
  const sslMode = opts.ssl ?? (local ? 'disable' : 'verify-full');
  return new Promise((resolve, reject) => {
    let sock = String(host).startsWith('/') ? net.connect(`${host}/.s.PGSQL.${port}`) : net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let ready = false;
    let closed = false;
    let sasl = null;
    let pid = null;
    const queue = []; // {text, params, resolve, reject}
    let current = null; // the query being answered: {fields, rows, command, error, ...}
    const timer = setTimeout(() => fail(new Error(`postgres: no answer from ${host}:${port} within ${timeoutMs} ms`)), timeoutMs);

    const fail = (err) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {}
      if (!ready) return reject(err);
      if (current) current.reject(err);
      for (const q of queue.splice(0)) q.reject(err);
      current = null;
      onClose(err);
    };
    const send = (b) => sock.write(b);

    const api = {
      get pid() {
        return pid;
      },
      query(text, params = []) {
        if (closed) return Promise.reject(new Error('postgres: the connection is closed'));
        return new Promise((res, rej) => {
          queue.push({ text, params, resolve: res, reject: rej });
          next();
        });
      },
      listen(channel) {
        return api.query(`LISTEN "${String(channel).replace(/"/g, '""')}"`);
      },
      close() {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        try {
          send(msg('X'));
          sock.end();
        } catch {}
        for (const q of queue.splice(0)) q.reject(new Error('postgres: the connection is closed'));
      },
    };

    const next = () => {
      if (!ready || current || !queue.length) return;
      current = { ...queue.shift(), fields: null, rows: [], command: null, error: null };
      // a Buffer goes as bytea (hex text input), an object as JSON
      const vals = current.params.map((v) => (v === null || v === undefined ? null : Buffer.isBuffer(v) ? Buffer.from('\\x' + v.toString('hex'), 'utf8') : Buffer.from(typeof v === 'object' ? JSON.stringify(v) : String(v), 'utf8')));
      send(
        Buffer.concat([
          msg('P', Buffer.concat([cstr(''), cstr(current.text), i16(0)])),
          msg('B', Buffer.concat([cstr(''), cstr(''), i16(0), i16(vals.length), ...vals.flatMap((v) => (v ? [i32(v.length), v] : [i32(-1)])), i16(0)])),
          msg('D', Buffer.concat([Buffer.from('P'), cstr('')])),
          msg('E', Buffer.concat([cstr(''), i32(0)])),
          msg('S'),
        ]),
      );
    };

    const onMessage = (type, body) => {
      const r = new Reader(body);
      switch (type) {
        case 'R': {
          const code = r.i32();
          if (code === 0) return; // authenticated
          if (code === 3) return send(msg('p', cstr(password)));
          if (code === 5) {
            const salt = r.bytes(4);
            const md5 = (x) => crypto.createHash('md5').update(x).digest('hex');
            return send(msg('p', cstr('md5' + md5(Buffer.concat([Buffer.from(md5(String(password) + user)), salt])))));
          }
          if (code === 10) {
            const mechs = [];
            for (let m; (m = r.cstr()); ) mechs.push(m);
            if (!mechs.includes('SCRAM-SHA-256')) return fail(new Error(`postgres: no supported login (${mechs.join(', ')})`));
            sasl = scram(password);
            return send(msg('p', Buffer.concat([cstr('SCRAM-SHA-256'), i32(sasl.first.length), sasl.first])));
          }
          if (code === 11) return send(msg('p', sasl.final(r.rest().toString('utf8'))));
          if (code === 12) return sasl.verify(r.rest().toString('utf8'));
          return fail(new Error(`postgres: unsupported login method ${code}`));
        }
        case 'K':
          pid = r.i32();
          return;
        case 'Z':
          if (!ready) {
            ready = true;
            clearTimeout(timer);
            resolve(api);
          } else if (current) {
            const q = current;
            current = null;
            if (q.error) q.reject(q.error);
            else q.resolve({ rows: q.rows, command: q.command });
          }
          return next();
        case 'T': {
          const n = r.i16();
          current.fields = [];
          for (let i = 0; i < n; i++) {
            const name = r.cstr();
            r.bytes(6);
            const oid = r.i32();
            r.bytes(8);
            current.fields.push({ name, parse: TYPES[oid] ?? ((v) => v) });
          }
          return;
        }
        case 'D': {
          const n = r.i16();
          const row = {};
          for (let i = 0; i < n; i++) {
            const len = r.i32();
            const f = current.fields[i];
            row[f.name] = len < 0 ? null : f.parse(r.bytes(len).toString('utf8'));
          }
          current.rows.push(row);
          return;
        }
        case 'C':
          if (current) current.command = r.cstr();
          return;
        case 'E': {
          const err = new PgError(errorFields(body));
          if (!ready) return fail(err);
          if (current) current.error ??= err;
          return;
        }
        case 'A': {
          r.i32();
          const channel = r.cstr();
          const payload = r.cstr();
          try {
            onNotify(channel, payload);
          } catch {}
          return;
        }
        default: // S ParameterStatus, N notice, 1 2 n I s: nothing to do
          return;
      }
    };

    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= 5) {
        const len = buf.readInt32BE(1);
        if (buf.length < len + 1) break;
        const type = String.fromCharCode(buf[0]);
        const body = buf.subarray(5, len + 1);
        buf = buf.subarray(len + 1);
        try {
          onMessage(type, body);
        } catch (e) {
          return fail(e);
        }
      }
    };

    const start = () => {
      sock.on('data', onData);
      const params = Buffer.concat([cstr('user'), cstr(user), cstr('database'), cstr(database), cstr('application_name'), cstr('atf'), cstr('client_encoding'), cstr('UTF8'), Buffer.from([0])]);
      send(msg(null, Buffer.concat([i32(PROTOCOL), params])));
    };
    const wire = (s) => {
      s.on('error', fail);
      s.on('close', () => fail(new Error('postgres: the connection was closed')));
    };

    wire(sock);
    sock.once('connect', () => {
      if (sslMode === 'disable') return start();
      send(msg(null, i32(SSL_REQUEST)));
      sock.once('data', (b) => {
        if (b[0] !== 0x53) return fail(new Error(`postgres: ${host} does not offer TLS`));
        sock.removeAllListeners('error');
        sock.removeAllListeners('close');
        const t = tls.connect({ socket: sock, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: sslMode === 'verify-full', ...(opts.ca ? { ca: opts.ca } : {}) });
        sock = t;
        wire(t);
        t.once('secureConnect', start);
      });
    });
  });
}
