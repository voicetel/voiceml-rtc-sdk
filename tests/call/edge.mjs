// A mock SIP edge for the browser call harness. It stands where the platform's
// edge stands for the built SDK, on loopback, so calls can be made and verified
// without the platform, an account or a person:
//
// - SIP over a secure WebSocket; a Digest challenge on REGISTER and on INVITE
//   that uses the access token as the password; OPTIONS keep-alives.
// - Forked ringing: an INVITE reaches every registration of its target, and the
//   others are cancelled when one answers.
// - A transparent relay between the browsers: every message goes to the other
//   side as it was sent, and the call is named by X-Twilio-CallSid on its
//   offer and on its answer, as the platform names it.
// - Requests the platform itself makes inside a call: REFER (a transfer), BYE
//   (the platform ends a leg) and MESSAGE (text from the application).
//
// Media never passes through it: the offer and the answer are relayed
// unchanged, so the two browsers send audio to each other directly. Every
// message of every call is kept, so a scenario checks what crossed the wire
// and not only what the browsers saw.
//
// It is not the platform. Nothing here shows what the platform's media server,
// routing, TwiML or recording do; that is what the live suite is for
// (docs/live-testing.md).

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';

/**
 * The SIP domain the mock edge serves. It is a reserved name (RFC 6761): it
 * never resolves, and the SDK has no default server for a domain outside the
 * platform's zone, so a missing `sip.server` throws when the Device is made
 * instead of connecting somewhere. A name under the platform's zone resolves
 * to one of its nodes, which this harness must never reach.
 */
export const EDGE_DOMAIN = 'mock.invalid';
if (!/^[a-z0-9-]+\.invalid$/.test(EDGE_DOMAIN)) {
  throw new Error(`EDGE_DOMAIN must be a reserved .invalid name; ${EDGE_DOMAIN} could resolve to the platform.`);
}
export const EDGE_ACCOUNT = `AC${'a'.repeat(32)}`;
export const EDGE_KEY = `SK${'b'.repeat(32)}`;
export const EDGE_APPLICATION = `AP${'c'.repeat(32)}`;
const CONTACT = `<sip:edge@${EDGE_DOMAIN};transport=ws>`;
const ALLOW = 'Allow: INVITE, ACK, CANCEL, BYE, OPTIONS, INFO, MESSAGE, NOTIFY, REFER';
const PARAM_TO = 'x-twilio-param-to';

// codeql[js/weak-cryptographic-algorithm]: SIP Digest is defined over MD5 (RFC 3261 §22, RFC 2617) and the platform's edge challenges with MD5, so a stand-in for it has no other form to answer in. The "password" is the access token of one request; nothing is stored.
// codeql[js/insufficient-password-hash]: not a password hash for storage: the MD5 of a SIP Digest response over one request's access token (RFC 3261 §22), which is never kept.
const md5 = (input) => createHash('md5').update(input).digest('hex');
const branch = () => `z9hG4bK${randomBytes(12).toString('hex')}`;
const live = (socket) => socket !== undefined && socket !== null && socket.readyState === 1;
const cseqOf = (message) => header(message, 'cseq').split(' ')[0];

/** The method of a CSeq header: `INVITE` of `1 INVITE`. */
export const methodOf = (message) => (header(message, 'cseq').split(' ')[1] ?? '').toUpperCase();
export const header = (message, name) => message.headers[name.toLowerCase()]?.[0] ?? '';
/** The user part of a SIP address: `alice` of `"Bob" <sip:alice@host>;tag=1`. */
export const userOf = (value) => value.match(/sips?:([^@>;]+)@/i)?.[1] ?? '';
/** The address between angle brackets, or the trimmed value when there are none. */
export const insideBrackets = (value) => value.match(/<([^>]+)>/)?.[1] ?? value.trim();

/** One SIP message: the start line, the headers by lower-case name, and the body. */
export function parseSip(raw) {
  const cut = raw.indexOf('\r\n\r\n');
  const head = cut < 0 ? raw : raw.slice(0, cut);
  const body = cut < 0 ? '' : raw.slice(cut + 4);
  const [start = '', ...lines] = head.split('\r\n');
  const headers = {};
  let last = '';
  for (const line of lines) {
    // A folded header continues the line before it.
    if ((line[0] === ' ' || line[0] === '\t') && last) {
      headers[last][headers[last].length - 1] += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    last = line.slice(0, colon).trim().toLowerCase();
    (headers[last] ??= []).push(line.slice(colon + 1).trim());
  }
  const [first = '', second = ''] = start.split(' ');
  const response = first === 'SIP/2.0';
  return { raw, method: response ? '' : first, status: response ? Number(second) : 0, uri: response ? '' : second, headers, body };
}

export function sipMessage(start, headers, body = '') {
  return [start, ...headers, `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n');
}

/** The parameters of a Digest answer, by lower-case name, quotes removed. */
export function parseDigest(value) {
  const out = {};
  if (!/^digest\s/i.test(value)) return out;
  const parts = [];
  let current = '';
  let quoted = false;
  for (const ch of value.replace(/^digest\s+/i, '')) {
    if (ch === '"') {
      quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const val = part.slice(eq + 1).trim();
    out[part.slice(0, eq).trim().toLowerCase()] = val.startsWith('"') && val.endsWith('"') ? val.slice(1, -1) : val;
  }
  return out;
}

/** RFC 7616 with MD5 and qop=auth, the form the SDK sends; `password` is the access token. */
export function verifyDigest(digest, method, password) {
  const { username, realm, nonce, uri, response, qop, nc, cnonce } = digest;
  if (!username || !realm || !nonce || !uri || !response) return false;
  const ha1 = md5(`${username}:${realm}:${password}`); // codeql[js/weak-cryptographic-algorithm]: RFC 3261 §22 Digest over MD5; the password is the access token of one request, nothing stored.
  const ha2 = md5(`${method}:${uri}`); // codeql[js/weak-cryptographic-algorithm]: RFC 3261 §22 Digest over MD5 (see the helper).
  const expected = qop === 'auth' ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`); // codeql[js/weak-cryptographic-algorithm]: RFC 3261 §22 Digest over MD5 (see the helper).
  return expected === response;
}

/** An access token for one identity, signed as the platform's key signs it. */
export function signToken(identity, { keySid = EDGE_KEY, secret, accountSid = EDGE_ACCOUNT, applicationSid = EDGE_APPLICATION, now = Math.floor(Date.now() / 1000), ttl = 900 } = {}) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = encode({ alg: 'HS256', typ: 'JWT', cty: 'twilio-fpa;v=1' });
  const claims = encode({
    iss: keySid,
    sub: accountSid,
    iat: now,
    exp: now + ttl,
    jti: `${keySid}-${randomBytes(8).toString('hex')}`,
    grants: { identity, voice: { incoming: { allow: true }, outgoing: { application_sid: applicationSid } } },
  });
  // codeql[js/insufficient-password-hash]: an HS256 JWT signature whose key is an API key secret, not a stored password, as the platform's key signs an access token.
  return `${head}.${claims}.${createHmac('sha256', secret).update(`${head}.${claims}`).digest('base64url')}`;
}

/** The claims of a token this edge's key signed and that has not expired; undefined otherwise. */
export function verifyToken(value, { keySid = EDGE_KEY, secret, accountSid = EDGE_ACCOUNT, now = Date.now() / 1000 } = {}) {
  try {
    const [head, body, signature] = String(value).split('.');
    if (!head || !body || !signature) return undefined;
    // codeql[js/insufficient-password-hash]: verifying an HS256 JWT signature keyed by an API key secret, not comparing stored passwords.
    const expected = createHmac('sha256', secret).update(`${head}.${body}`).digest();
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return claims.iss === keySid && claims.sub === accountSid && Number(claims.exp) > now ? claims : undefined;
  } catch {
    return undefined;
  }
}

/** Removes every line of one header (and its folded continuations) from a raw message. */
export function stripHeader(raw, name) {
  const cut = raw.indexOf('\r\n\r\n');
  if (cut < 0) return raw;
  const pattern = new RegExp(`^${name}:[^\\r\\n]*\\r\\n(?:[ \\t][^\\r\\n]*\\r\\n)*`, 'gim');
  return raw.slice(0, cut).replace(pattern, '') + raw.slice(cut);
}

/**
 * RFC 4733 removed from an offer. The callee's answer then carries no
 * telephone-event either, so the caller's peer connection has no DTMF sender
 * and the SDK sends digits as SIP INFO, which this edge can see.
 * Content-Length is corrected.
 */
export function stripTelephoneEvent(raw) {
  const cut = raw.indexOf('\r\n\r\n');
  if (cut < 0) return raw;
  const head = raw.slice(0, cut);
  const body = raw.slice(cut + 4);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(eol);
  const types = new Set();
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+) telephone-event\/\d+/i.exec(line);
    if (match) types.add(match[1]);
  }
  if (types.size === 0) return raw;
  const payload = (line) => /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)/i.exec(line)?.[1];
  const kept = lines
    .filter((line) => !payload(line) || !types.has(payload(line)))
    .map((line) => {
      const audio = /^m=audio (\d+) (\S+) (\S+) (.+)$/i.exec(line);
      return audio ? `m=audio ${audio[1]} ${audio[2]} ${audio[3]} ${audio[4].split(' ').filter((type) => !types.has(type)).join(' ')}` : line;
    });
  const sdp = kept.join(eol);
  return `${head.replace(/Content-Length: *\d+/i, `Content-Length: ${Buffer.byteLength(sdp)}`)}\r\n\r\n${sdp}`;
}

export class MockEdge {
  constructor({ secret = randomBytes(32).toString('hex'), log = () => {} } = {}) {
    this.secret = secret;
    this.log = log;
    /** Registered sockets by identity: more than one is a forked registration. */
    this.lines = new Map();
    /** Every call by Call-ID, kept after it ends so scenarios can inspect it. */
    this.calls = new Map();
    /** Registrations that proved their credentials, in order. */
    this.registrations = [];
    /** Challenges issued and not yet answered: a nonce answers one request. */
    this.nonces = new Set();
    /** Texts sent outside any call, once their Digest checked out. */
    this.texts = [];
    /** How many Digest challenges were sent. */
    this.challenges = 0;
    /** Set before a call is placed to take its digits over SIP INFO (see stripTelephoneEvent). */
    this.infoDigits = false;
    /** The To tag the edge puts on its own answers to a request that carries none: challenges and refusals. */
    this.tag = randomBytes(4).toString('hex');
    this.sequence = 0;
    this.wss = undefined;
  }

  /** Serves SIP over the `sip` subprotocol of an HTTPS server. */
  attach(server) {
    this.wss = new WebSocketServer({ server, handleProtocols: (protocols) => (protocols.has('sip') ? 'sip' : false) });
    this.wss.on('connection', (socket) => {
      socket.on('message', (data) => this.receive(socket, String(data)));
      socket.on('close', () => this.forget(socket));
      socket.on('error', () => this.forget(socket));
    });
    return this;
  }

  close() {
    for (const socket of this.wss?.clients ?? []) socket.terminate();
    this.wss?.close();
  }

  token(identity) {
    return signToken(identity, { secret: this.secret });
  }

  /** The most recent call the edge saw, ended or not. */
  lastCall() {
    return [...this.calls.values()].at(-1);
  }

  /** How many connections are registered under an identity. */
  registered(identity) {
    return this.lines.get(identity)?.size ?? 0;
  }

  /** Every request of one method the edge saw inside a call, in order. */
  requests(method) {
    return [...this.calls.values()].flatMap((call) => call.messages.filter((entry) => entry.message.method === method).map((entry) => entry.message));
  }

  /** Every response with one status a browser sent inside a call, in order. */
  responses(status) {
    return [...this.calls.values()].flatMap((call) => call.messages.filter((entry) => entry.message.status === status).map((entry) => entry.message));
  }

  send(socket, text) {
    if (live(socket)) socket.send(text);
  }

  /** A socket that closed is no longer a registration of anything. */
  forget(socket) {
    for (const [identity, sockets] of this.lines) {
      sockets.delete(socket);
      if (sockets.size === 0) this.lines.delete(identity);
    }
  }

  reply(socket, request, status, reason, extra = [], body = '') {
    const to = header(request, 'to');
    this.send(socket, sipMessage(`SIP/2.0 ${status} ${reason}`, [
      ...(request.headers.via ?? []).map((via) => `Via: ${via}`),
      `From: ${header(request, 'from')}`,
      `To: ${/;tag=/i.test(to) ? to : `${to};tag=${this.tag}`}`,
      `Call-ID: ${header(request, 'call-id')}`,
      `CSeq: ${header(request, 'cseq')}`,
      ...extra,
    ], body));
  }

  challenge(socket, request, status) {
    const nonce = randomBytes(16).toString('hex');
    this.nonces.add(nonce);
    this.challenges += 1;
    const name = status === 401 ? 'WWW-Authenticate' : 'Proxy-Authenticate';
    const reason = status === 401 ? 'Unauthorized' : 'Proxy Authentication Required';
    this.reply(socket, request, status, reason, [`${name}: Digest realm="${EDGE_DOMAIN}", nonce="${nonce}", algorithm=MD5, qop="auth"`]);
  }

  /**
   * Answers a request that needs Digest credentials and returns the identity it
   * proves, or null after refusing it: the token is both the digest password
   * and the proof of the identity, the username must be the request's own user,
   * and a nonce answers one request.
   */
  authenticate(socket, request, status) {
    const supplied = header(request, status === 401 ? 'authorization' : 'proxy-authorization');
    if (!supplied) {
      this.challenge(socket, request, status);
      return null;
    }
    const digest = parseDigest(supplied);
    const claims = verifyToken(digest.token, { secret: this.secret });
    if (!claims || !this.nonces.delete(digest.nonce) || !verifyDigest(digest, request.method, digest.token)) {
      this.reply(socket, request, 403, 'Forbidden', ['X-Twilio-Error: 31204']);
      return null;
    }
    const identity = userOf(header(request, request.method === 'REGISTER' ? 'to' : 'from'));
    if (digest.username !== identity || claims.grants?.identity !== identity) {
      this.reply(socket, request, 403, 'Forbidden', ['X-Twilio-Error: 31201']);
      return null;
    }
    return identity;
  }

  receive(socket, raw) {
    const message = parseSip(raw);
    if (!message.method && !message.status) return; // the transport's CRLF keep-alive
    this.log(message);
    if (!message.method) return this.respond(socket, message);
    const call = this.calls.get(header(message, 'call-id'));
    switch (message.method) {
      case 'REGISTER':
        return this.register(socket, message);
      case 'OPTIONS':
        return this.reply(socket, message, 200, 'OK', [ALLOW]);
      case 'INVITE':
        return call ? this.relay(socket, call, message) : this.relayInvite(socket, message);
      case 'MESSAGE':
        return call ? this.relay(socket, call, message) : this.text(socket, message);
      case 'CANCEL':
        return this.cancel(socket, message, call);
      case 'ACK':
        return call?.answered ? this.relay(socket, call, message) : undefined; // the ACK of a refusal ends here
      default:
        return call ? this.relay(socket, call, message) : this.reply(socket, message, 481, 'Call/Transaction Does Not Exist');
    }
  }

  register(socket, request) {
    const identity = this.authenticate(socket, request, 401);
    if (identity === null) return;
    const contact = header(request, 'contact');
    const expires = Number(header(request, 'expires')) || Number(/expires=(\d+)/i.exec(contact)?.[1]) || 0;
    this.registrations.push({ identity, expires, contact, authorization: header(request, 'authorization') });
    this.forget(socket);
    if (expires > 0) {
      if (!this.lines.has(identity)) this.lines.set(identity, new Set());
      this.lines.get(identity).add(socket);
    }
    const address = contact.replace(/;expires=\d+(?![^<]*>)/i, '');
    this.reply(socket, request, 200, 'OK', [`Contact: ${address};expires=${expires}`, `Expires: ${expires}`, `Date: ${new Date().toUTCString()}`]);
  }

  /** A text outside any call: challenged like a registration, then accepted. */
  text(socket, request) {
    if (this.authenticate(socket, request, 401) === null) return;
    this.texts.push({ from: userOf(header(request, 'from')), to: userOf(header(request, 'to')), contentType: header(request, 'content-type'), body: request.body });
    this.reply(socket, request, 202, 'Accepted');
  }

  /** The identity an INVITE is for: its request line, or else the `To` the caller passed. */
  targetOf(request) {
    return userOf(request.uri) || String(header(request, PARAM_TO) || '');
  }

  /** A new INVITE: challenged, forwarded to every registration of its target, then rung. */
  relayInvite(socket, request) {
    const identity = this.authenticate(socket, request, 407);
    if (identity === null) return;
    const call = {
      id: header(request, 'call-id'),
      caller: identity,
      /** The caller's connection, and its INVITE for the CANCEL of a fork. */
      a: socket,
      invite: request,
      /** The registrations of the target that are still ringing. */
      targets: new Set(this.lines.get(this.targetOf(request)) ?? []),
      /** The callee whose 200 OK the caller received, and that answer. */
      answered: null,
      answer: null,
      /** Once the edge speaks as a side's far end, it answers that side itself. */
      asFarEnd: { caller: false, callee: false },
      /** The CSeq numbers the edge used as each side's far end. */
      used: { caller: 0, callee: 0 },
      infoDigits: false,
      ended: false,
      callSid: `CA${(++this.sequence).toString(16).padStart(32, '0')}`,
      messages: [],
      /** Digits the caller and the callee sent as SIP INFO, in order. */
      digits: '',
      remoteDigits: '',
      /** Texts exchanged inside the call. */
      texts: [],
    };
    this.calls.set(call.id, call);
    call.messages.push({ from: 'caller', message: request });
    if (call.targets.size === 0) {
      call.ended = true;
      this.reply(socket, request, 404, 'Not Found');
      return;
    }
    // A transfer's Replaces names a dialog of the transferring side, which the
    // platform ends itself: it does not reach the transfer target.
    let offer = stripHeader(request.raw, 'Replaces');
    if (this.infoDigits) {
      call.infoDigits = true;
      this.infoDigits = false;
      offer = stripTelephoneEvent(offer);
    }
    // The callee's own 100 and 180 reach the caller as sent, tags included, so
    // both ends share one dialog and the caller's ACK carries the callee's tag,
    // which is what confirms the callee's answer. A 180 of the edge's own, with
    // the edge's tag, left the callee unconfirmed: it retransmitted its 200 and
    // never sent a BYE.
    for (const peer of call.targets) this.send(peer, this.withCallSid(offer, call));
  }

  /** The platform names a call's offer and its answer with the identifiers the SDK reads. */
  withCallSid(raw, call) {
    if (/^X-Twilio-CallSid:/im.test(raw)) return raw;
    return raw.replace('\r\nContent-Length:', `\r\nX-Twilio-CallSid: ${call.callSid}\r\nX-Twilio-AccountSid: ${EDGE_ACCOUNT}\r\nContent-Length:`);
  }

  /** A request inside a dialog goes to the other side as it was sent. */
  relay(socket, call, request) {
    const side = socket === call.a ? 'caller' : 'callee';
    const fromCaller = side === 'caller';
    call.messages.push({ from: side, message: request });
    if (call.asFarEnd[side]) return this.answerAsFarEnd(socket, call, side, request);
    if (request.method === 'INFO' && /dtmf-relay/i.test(header(request, 'content-type'))) {
      const digits = [...request.body.matchAll(/Signal=([0-9A-D#*])/g)].map((match) => match[1]).join('');
      if (fromCaller) call.digits += digits;
      else call.remoteDigits += digits;
    }
    if (request.method === 'MESSAGE') call.texts.push({ from: side, body: request.body });
    if (request.method === 'BYE') call.ended = true;
    this.send(fromCaller ? call.answered : call.a, request.raw);
  }

  /**
   * The edge stands for this side's far end from now on, so it answers the side
   * itself: its BYE ends the other leg too, as the platform's does.
   */
  answerAsFarEnd(socket, call, side, request) {
    if (request.method === 'BYE') {
      this.reply(socket, request, 200, 'OK');
      call.ended = true;
      const other = side === 'caller' ? 'callee' : 'caller';
      if (call.answer && live(other === 'caller' ? call.a : call.answered)) this.endLeg(call, other);
      return;
    }
    if (request.method === 'NOTIFY' || request.method === 'MESSAGE' || request.method === 'INFO') return this.reply(socket, request, 200, 'OK');
    return this.reply(socket, request, 481, 'Call/Transaction Does Not Exist');
  }

  /** A response from one side goes back to the other; the answer names the call. */
  respond(socket, response) {
    const call = this.calls.get(header(response, 'call-id'));
    if (!call) return;
    const method = methodOf(response);
    const fromCaller = socket === call.a;
    const side = fromCaller ? 'caller' : 'callee';
    call.messages.push({ from: side, message: response });
    // An answer to a request of the edge's own is not the other side's to see.
    if (call.asFarEnd[side]) return;
    if (fromCaller) {
      this.send(call.answered, response.raw);
      if (method === 'BYE' && response.status < 300) call.ended = true;
      return;
    }
    if (!call.targets.has(socket)) return; // a fork the edge cancelled: its answers end here
    const initial = method === 'INVITE' && header(response, 'cseq') === header(call.invite, 'cseq');
    if (initial && response.status === 200) {
      if (call.answered) return; // a second answer of a fork
      call.answered = socket;
      call.answer = response;
      for (const other of call.targets) if (other !== socket) this.cancelTarget(call, other);
      this.send(call.a, this.withCallSid(response.raw, call));
      return;
    }
    if (initial && response.status >= 300) {
      call.targets.delete(socket);
      // Another registration of the target still rings.
      if (call.answered || [...call.targets].some((target) => live(target))) return;
      call.ended = true;
    }
    if (method === 'BYE' && response.status < 300) call.ended = true;
    this.send(call.a, response.raw);
  }

  /** The caller cancels its INVITE: the callee gets the CANCEL, and its 487 goes back. */
  cancel(socket, request, call) {
    if (!call || socket !== call.a) return this.reply(socket, request, 481, 'Call/Transaction Does Not Exist');
    call.messages.push({ from: 'caller', message: request });
    this.reply(socket, request, 200, 'OK');
    for (const target of call.targets) if (target !== call.answered && live(target)) this.send(target, request.raw);
  }

  /** Stops ringing one callee: a CANCEL matching its INVITE. Its answers end here. */
  cancelTarget(call, socket) {
    const invite = call.invite;
    call.targets.delete(socket);
    this.send(socket, sipMessage(`CANCEL ${invite.uri} SIP/2.0`, [
      ...(invite.headers.via ?? []).map((via) => `Via: ${via}`),
      'Max-Forwards: 70',
      `From: ${header(invite, 'from')}`,
      `To: ${header(invite, 'to')}`,
      `Call-ID: ${call.id}`,
      `CSeq: ${cseqOf(invite)} CANCEL`,
    ]));
  }

  /** The platform refuses the call for the caller, as for a target it cannot reach. */
  giveUp(call, status, reason) {
    for (const socket of call.targets) if (socket !== call.answered) this.cancelTarget(call, socket);
    call.ended = true;
    this.reply(call.a, call.invite, status, reason);
  }

  /**
   * A request the edge sends inside the dialog as the far end of `side`: the
   * caller's leg sees the callee, and the other way round. It carries the next
   * CSeq that side's far end would use, because sip.js refuses a request whose
   * number is not higher than the last it saw. From then on the edge answers
   * that side itself.
   */
  dialog(call, side, method, extra = [], body = '') {
    const answer = call.answer;
    const toCaller = side === 'caller';
    const socket = toCaller ? call.a : call.answered;
    if (!answer || !live(socket)) throw new Error(`the ${side} of call ${call.id} has no answered leg`);
    const far = side === 'caller' ? 'callee' : 'caller';
    const seen = call.messages.filter((entry) => entry.from === far && entry.message.method && entry.message.method !== 'ACK' && entry.message.method !== 'CANCEL');
    const cseq = Math.max(0, ...seen.map((entry) => Number(cseqOf(entry.message)) || 0)) + call.used[side] + 1;
    call.used[side] += 1;
    call.asFarEnd[side] = true;
    const from = toCaller ? header(answer, 'to') : header(call.invite, 'from');
    const to = toCaller ? header(call.invite, 'from') : header(answer, 'to');
    const target = insideBrackets(header(toCaller ? call.invite : answer, 'contact'));
    this.send(socket, sipMessage(`${method} ${target} SIP/2.0`, [
      `Via: SIP/2.0/WSS ${EDGE_DOMAIN};branch=${branch()}`,
      'Max-Forwards: 70',
      `From: ${from}`,
      `To: ${to}`,
      `Call-ID: ${call.id}`,
      `CSeq: ${cseq} ${method}`,
      `Contact: ${CONTACT}`,
      ...extra,
    ], body));
    return cseq;
  }

  /** Asks one side to call `target` instead (a blind transfer). */
  refer(call, side, target, { referredBy } = {}) {
    return this.dialog(call, side, 'REFER', [
      `Refer-To: <sip:${target}@${EDGE_DOMAIN}>`,
      ...(referredBy ? [`Referred-By: <sip:${referredBy}@${EDGE_DOMAIN}>`] : []),
    ]);
  }

  /** Ends one side's leg, as the platform does after a transfer. */
  endLeg(call, side) {
    return this.dialog(call, side, 'BYE');
  }

  /** Ends the call from the platform's side: both legs. */
  endCall(call) {
    this.endLeg(call, 'callee');
    this.endLeg(call, 'caller');
  }

  /** A text from the application to one side of a call, in the SDK's own envelope. */
  say(call, side, content, contentType = 'text/plain') {
    const body = JSON.stringify({ content, contentType, messageType: 'user-defined-message', voiceEventSid: `UE${randomBytes(8).toString('hex')}` });
    return this.dialog(call, side, 'MESSAGE', ['Content-Type: application/json', 'Content-Disposition: render'], body);
  }
}
