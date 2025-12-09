// src/services/whatsapp.js
const prisma = require('../config/prisma');
const fs = require('fs');
const path = require('path');

const baileys = require('@whiskeysockets/baileys');
const makeWASocket = baileys.default;
const {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers
} = baileys;

let sock = null;
let sessionRow = null;
let initializing = false;
let lastQR = null; // latest QR string

// ---------- helpers ----------

async function getOrCreateSessionRow() {
  if (sessionRow) return sessionRow;

  let row = await prisma.whatsAppSession.findFirst();
  if (!row) {
    row = await prisma.whatsAppSession.create({
      data: {
        status: 'disconnected',
        label: 'Primary OTP sender'
      }
    });
  }
  sessionRow = row;
  return row;
}

function toJid(phone) {
  const digits = (phone || '').replace(/[^\d]/g, '');
  const normalized = digits.length === 10 ? `91${digits}` : digits;
  return `${normalized}@s.whatsapp.net`;
}

// ---------- socket bootstrap ----------

async function startSocket() {
  const row = await getOrCreateSessionRow();

  // If we explicitly want a fresh pairing, clear auth
  if (row.status === 'needs_pairing') {
    const authPath = path.join(process.cwd(), 'wa-auth');
    try {
      fs.rmSync(authPath, { recursive: true, force: true });
      console.log('Cleared wa-auth because status=needs_pairing');
    } catch (e) {
      console.error('Failed to clear wa-auth:', e);
    }
    lastQR = null;
  }

  const { state, saveCreds } = await useMultiFileAuthState('wa-auth');

  sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    browser: Browsers.macOS('Google Chrome'),
    defaultQueryTimeoutMs: undefined
  });

  sock.isConnected = false;

  sock.ev.on('creds.update', async () => {
    await saveCreds();
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      // new QR generated → store it
      lastQR = qr;
      console.log('New WhatsApp QR received (length):', qr.length);

      const rowNow = await getOrCreateSessionRow();
      sessionRow = await prisma.whatsAppSession.update({
        where: { id: rowNow.id },
        data: {
          status: 'qr_pending',
          lastLoginCode: null,
          lastLoginCodeExpiresAt: null,
          lastError: null
        }
      });
    }

    if (connection === 'open') {
      console.log('WhatsApp connected (socket open)');
      sock.isConnected = true;
      lastQR = null; // no QR while connected

      const me = sock.user;
      const rowNow = await getOrCreateSessionRow();

      sessionRow = await prisma.whatsAppSession.update({
        where: { id: rowNow.id },
        data: {
          status: 'connected',
          phone: me?.id?.split(':')[0] || rowNow.phone,
          lastConnectedAt: new Date(),
          lastError: null,
          lastLoginCode: null,
          lastLoginCodeExpiresAt: null
        }
      });
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const reasonText = lastDisconnect?.error
        ? String(lastDisconnect.error)
        : String(statusCode);

      console.log('WhatsApp disconnected:', statusCode, reasonText);

      sock.isConnected = false;
      let newStatus = 'disconnected';

      if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
        newStatus = 'needs_pairing';
        console.log('Marking WhatsApp session as needs_pairing (401/loggedOut)');
      }

      if (statusCode === 408) {
        newStatus = 'needs_pairing';
        console.log('Marking WhatsApp session as needs_pairing (QR timed out)');
      }

      const rowNow = await getOrCreateSessionRow();
      sessionRow = await prisma.whatsAppSession.update({
        where: { id: rowNow.id },
        data: {
          status: newStatus,
          lastError: reasonText
        }
      });

      if (newStatus === 'disconnected') {
        console.log('Reconnecting WhatsApp in 5s...');
        setTimeout(() => {
          startSocket().catch(console.error);
        }, 5000);
      }

      if (newStatus === 'needs_pairing') {
        // next admin reset will clear auth and generate new QR
        lastQR = null;
      }
    }
  });
}

// ---------- public API ----------

// called in server.js
async function init() {
  if (initializing) return;
  initializing = true;
  try {
    const row = await getOrCreateSessionRow();

    if (
      row.status === 'connected' ||
      row.status === 'disconnected' ||
      row.status === 'qr_pending'
    ) {
      await startSocket();
    } else {
      console.log(
        'WhatsApp init: status is',
        row.status,
        '- waiting for admin reset/pair'
      );
    }
  } catch (err) {
    console.error('WhatsApp init failed:', err);
  } finally {
    initializing = false;
  }
}

// admin: hard reset session → next socket start will give fresh QR
async function resetSession(ownerId) {
  const row = await getOrCreateSessionRow();

  const authPath = path.join(process.cwd(), 'wa-auth');
  try {
    fs.rmSync(authPath, { recursive: true, force: true });
    console.log('Manually cleared wa-auth via admin reset');
  } catch (e) {
    console.error('Failed to clear wa-auth folder:', e);
  }

  lastQR = null;

  sessionRow = await prisma.whatsAppSession.update({
    where: { id: row.id },
    data: {
      ownerId: ownerId || row.ownerId,
      status: 'qr_pending',
      phone: null,
      lastLoginCode: null,
      lastLoginCodeExpiresAt: null,
      lastConnectedAt: null,
      lastError: null
    }
  });

  // start socket to generate QR
  await startSocket();

  return true;
}

function getStatus() {
  if (!sessionRow) {
    return {
      connected: false,
      status: 'unknown'
    };
  }
  return {
    connected: sessionRow.status === 'connected',
    status: sessionRow.status,
    phone: sessionRow.phone,
    lastError: sessionRow.lastError
  };
}

function getQR() {
  return lastQR;
}

async function sendOtpViaWhatsApp(toPhone, otp) {
  const row = await getOrCreateSessionRow();

  if (!sock || !sock.isConnected || row.status !== 'connected') {
    console.log('WA not connected, cannot send OTP via WhatsApp');
    return false;
  }

  const msg = `Your FixMyIndia login OTP is: *${otp}*\n\nDo not share this code with anyone.`;

  try {
    await sock.sendMessage(toJid(toPhone), { text: msg });
    return true;
  } catch (err) {
    console.error('Failed to send WA OTP:', err);
    return false;
  }
}

module.exports = {
  init,
  resetSession,
  getStatus,
  getQR,
  sendOtpViaWhatsApp
};
