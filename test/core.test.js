const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizePhone,
  isValidIndianPhone,
  maskPhone,
  hashPhone,
  encryptSecret,
  decryptSecret,
  hashPassword,
  verifyPassword,
  generateApiKey,
  generatePairingCode,
  signWebhookPayload,
} = require('../dist/common/crypto');

const UniversalDialer = require('../sdk/universal-dialer.js');

const { parseContactsCsv, escapeCsvCell } = require('../dist/common/csv');

const {
  canTransitionAttempt,
  canStartCampaign,
  canResumeCampaign,
  canStopCampaign,
  isWithinCallingHours,
} = require('../dist/common/state-machine');

const { MockProvider } = require('../dist/calling/mock.provider');
const { CONFIG } = require('../dist/config/env');
const {
  formatCallDateTime,
  formatDurationHms,
  generateRecordingFilename,
  detectAudioExtension,
  buildS3CallRecord,
  validateS3CallRecord,
} = require('../dist/common/call-record');

const { parseJsonObjectSafe } = require('../dist/ai/ai.service');

test('phone normalization supports Indian 10-digit, 0-prefix, 91-prefix, and E.164', () => {
  assert.equal(normalizePhone('9876543210'), '+919876543210');
  assert.equal(normalizePhone('09876543210'), '+919876543210');
  assert.equal(normalizePhone('91 98765-43210'), '+919876543210');
  assert.equal(normalizePhone('+919876543210'), '+919876543210');
  assert.equal(normalizePhone('+14155552671'), '+14155552671');
  assert.equal(normalizePhone('12345'), null);
  assert.equal(isValidIndianPhone('+919876543210'), true);
  assert.equal(isValidIndianPhone('+14155552671'), false);
});

test('phone masking and deterministic HMAC hash work correctly', () => {
  const masked = maskPhone('+919876543210');
  assert.equal(masked.startsWith('+91'), true);
  assert.equal(masked.endsWith('3210'), true);
  assert.equal(masked.includes('987654'), false);

  const h1 = hashPhone('+919876543210');
  const h2 = hashPhone('+919876543210');
  const h3 = hashPhone('+919876543211');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
});

test('AES-256-GCM encryption round-trips and password hashing verifies', () => {
  const enc = encryptSecret('+919876543210');
  assert.notEqual(enc, '+919876543210');
  assert.equal(decryptSecret(enc), '+919876543210');

  const pwHash = hashPassword('Str0ngPass!');
  assert.equal(verifyPassword('Str0ngPass!', pwHash), true);
  assert.equal(verifyPassword('wrong-pass', pwHash), false);

  const key = generateApiKey();
  assert.ok(key.raw.startsWith('ud_live_'));
  assert.equal(key.prefix.length, 14);
  assert.equal(key.hash.length, 64);
});

test('CSV parser handles quoted headers, BOM, metadata, and plain lists', () => {
  const csv = '\uFEFFphone,name,external_ref,consent_source,city\r\n'
    + '+919876543210,"Sharma, Aarav",L101,web_form,Pune\r\n'
    + '9876543211,Priya,L102,app,Mumbai\r\n';
  const rows = parseContactsCsv(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'Sharma, Aarav');
  assert.equal(rows[0].externalRef, 'L101');
  assert.equal(rows[0].consentSource, 'web_form');
  assert.deepEqual(rows[0].metadata, { city: 'Pune' });

  const plain = parseContactsCsv('+919876543210\n9876543211');
  assert.equal(plain.length, 2);
  assert.equal(plain[1].phone, '9876543211');

  assert.equal(escapeCsvCell('a,b'), '"a,b"');
  assert.equal(escapeCsvCell('a"b'), '"a""b"');
});

test('campaign and monotonic attempt state machines block invalid transitions', () => {
  assert.equal(canStartCampaign('draft'), true);
  assert.equal(canStartCampaign('stopped'), false);
  assert.equal(canResumeCampaign('stopped'), true);
  assert.equal(canResumeCampaign('draft'), false);
  assert.equal(canStopCampaign('running'), true);
  assert.equal(canStopCampaign('completed'), false);

  assert.equal(canTransitionAttempt('initiating', 'ringing'), true);
  assert.equal(canTransitionAttempt('ringing', 'answered'), true);
  assert.equal(canTransitionAttempt('answered', 'completed'), true);
  assert.equal(canTransitionAttempt('completed', 'ringing'), false);
  assert.equal(canTransitionAttempt('interrupted', 'completed'), false);
  assert.equal(canTransitionAttempt('answered', 'ringing'), false);
  assert.equal(canTransitionAttempt('hangup_pending', 'interrupted'), true);
  assert.equal(canTransitionAttempt('hangup_pending', 'ringing'), false);

  const istNoon = new Date('2026-12-23T06:30:00Z'); // 12:00 IST
  assert.equal(isWithinCallingHours(10, 21, 'Asia/Kolkata', istNoon).allowed, true);
  const istNight = new Date('2026-12-23T17:30:00Z'); // 23:00 IST
  assert.equal(isWithinCallingHours(10, 21, 'Asia/Kolkata', istNight).allowed, false);
});

test('MockProvider handles initiateCall, hard hangup, status, and HMAC webhook verification', async () => {
  const provider = new MockProvider();
  const init = await provider.initiateCall({
    attemptId: 'att-1',
    idempotencyKey: 'camp:c1:1',
    campaignId: 'camp-1',
    companyId: 'co-1',
    agentPhone: '+919000000000',
    customerPhone: '+919876543210',
    callCategory: 'service',
    webhookUrl: '/webhooks/calls/mock',
  });
  assert.equal(init.accepted, true);
  assert.ok(init.providerCallSid.startsWith('mock_'));

  const before = await provider.getCallStatus(init.providerCallSid);
  assert.equal(before.status, 'ringing');

  const hangup = await provider.hangupCall(init.providerCallSid);
  assert.equal(hangup.accepted, true);

  const after = await provider.getCallStatus(init.providerCallSid);
  assert.equal(after.status, 'interrupted');
  assert.equal(after.hangupCause, 'api_hangup');

  const payload = JSON.stringify({ providerCallSid: init.providerCallSid, status: 'completed', durationSeconds: 12 });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signWebhookPayload(CONFIG.providerWebhookSecret, ts, payload);

  assert.equal(
    provider.verifyWebhook({ 'x-mock-signature': sig, 'x-mock-timestamp': ts }, payload),
    true,
  );
  assert.equal(
    provider.verifyWebhook({ 'x-mock-signature': 'bad', 'x-mock-timestamp': ts }, payload),
    false,
  );

  const parsed = provider.parseWebhook(JSON.parse(payload));
  assert.equal(parsed.status, 'completed');
  assert.equal(parsed.durationSeconds, 12);
});

test('pairing code generator and UniversalDialer browser SDK load properly', () => {
  const code = generatePairingCode();
  assert.match(code, /^\d{6}$/);

  const client = UniversalDialer.create({
    serverUrl: 'https://dialer.example.com/',
    webAccessToken: 'tok_test',
  });
  assert.equal(client.serverUrl, 'https://dialer.example.com');
  assert.equal(typeof client.connect, 'function');
  assert.equal(typeof client.requestPairingCode, 'function');
  assert.equal(typeof client.startCampaign, 'function');
  assert.equal(typeof client.resumeCampaign, 'function');
  assert.equal(typeof client.stopCampaign, 'function');
});

test('S3 call record formats IST 24h time, DD-MM-YYYY date, HH:MM:SS duration, and .mp3 filename', () => {
  // 2026-12-27T14:29:00Z == 19:59 IST on 27-12-2026
  const startedAt = new Date('2026-12-27T14:29:00Z');
  const dt = formatCallDateTime(startedAt, 'Asia/Kolkata');
  assert.equal(dt.date, '27-12-2026');
  assert.equal(dt.time, '19:59');
  assert.equal(formatDurationHms(159), '00:02:39');

  const filename = generateRecordingFilename('mp3');
  assert.match(filename, /^[a-f0-9]{24}\.mp3$/);

  const rec = buildS3CallRecord({
    name: 'manohar',
    dialer: '+91698741235',
    recipient: '+917894561230',
    startedAt,
    durationSeconds: 159,
    filename,
    timezone: 'Asia/Kolkata',
  });
  assert.deepEqual(rec, {
    name: 'manohar',
    dialer: '+91698741235',
    recipient: '+917894561230',
    time: '19:59',
    duration: '00:02:39',
    date: '27-12-2026',
    filename,
  });

  // Any audio format is detected and preserved (wav, m4a, ogg, amr, etc.)
  assert.equal(detectAudioExtension('https://cdn.example.com/rec/123.wav', null), 'wav');
  assert.equal(detectAudioExtension('https://cdn.example.com/rec/123.m4a?sig=x', null), 'm4a');
  assert.equal(detectAudioExtension('https://cdn.example.com/rec/123', 'audio/ogg; codecs=opus'), 'ogg');
  assert.equal(detectAudioExtension('https://cdn.example.com/rec/123', 'audio/mp4'), 'm4a');
  assert.equal(detectAudioExtension('https://cdn.example.com/rec/123.amr', 'application/octet-stream'), 'amr');

  // Strict S3 format validator catches malformed date/time/duration/phone/filename
  assert.deepEqual(validateS3CallRecord(rec), { valid: true, issues: [] });
  assert.deepEqual(validateS3CallRecord({ ...rec, filename: null }), { valid: true, issues: [] });
  const bad = validateS3CallRecord({
    name: '',
    dialer: '123',
    recipient: '+917894561230',
    time: '25:99',
    duration: '2:39',
    date: '2026-12-27',
    filename: 'noext',
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.issues.length >= 5);
});

test('AI JSON response parser handles clean JSON, markdown fences, prose, and invalid text', () => {
  assert.deepEqual(
    parseJsonObjectSafe('{"summary":"Interested","sentiment":"positive"}'),
    { summary: 'Interested', sentiment: 'positive' },
  );
  assert.deepEqual(
    parseJsonObjectSafe('```json\n{"summary":"Call back","priority":"high"}\n```'),
    { summary: 'Call back', priority: 'high' },
  );
  assert.deepEqual(
    parseJsonObjectSafe('Here is your result:\n{"summary":"Busy"}\nThanks!'),
    { summary: 'Busy' },
  );
  assert.equal(parseJsonObjectSafe('No JSON here at all'), null);
});
