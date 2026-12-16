// src/services/whatsapp.js
const prisma = require('../config/prisma');
const fs = require('fs');
const path = require('path');

const baileys = require('@whiskeysockets/baileys');
const log = require('../lib/logger');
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

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// ---------- OTP Templates and Messages ----------

const OTP_TEMPLATES = [
  // Tech & Modern (10)
  (otp) => `🚀 *Login Rocket Launch!*\n\n🛡️ **ACCESS CODE:**\n📱 *${otp}* (OTP)\n\nLaunch window: 5 minutes only!`,
  (otp) => `🔐 *Digital Vault Unlocked*\n\n🔢 **SECURITY PIN:**\n📱 *${otp}* (OTP)\n\nVault closes in: 300 seconds`,
  (otp) => `🤖 *AI Security Dispatch*\n\n✅ **VERIFICATION CODE:**\n📱 *${otp}* (OTP)\n\nBeep boop - authenticating!`,
  (otp) => `💾 *System Access Granted*\n\n🔑 **LOGIN TOKEN:**\n📱 *${otp}* (OTP)\n\nToken validity: Limited edition`,
  (otp) => `📱 *Biometric Backup Code*\n\n🆔 **MANUAL OVERRIDE:**\n📱 *${otp}* (OTP)\n\nWhen face ID fails, this prevails!`,
  (otp) => `🌐 *Network Authentication*\n\n🚪 **ACCESS GATEWAY:**\n📱 *${otp}* (OTP)\n\nConnecting you to FixMyIndia...`,
  (otp) => `⚡ *Quick Auth Injection*\n\n💉 **DIGITAL SERUM:**\n📱 *${otp}* (OTP)\n\nEffects last 5 minutes`,
  (otp) => `🔌 *Connection Established*\n\n🔑 **SESSION KEY:**\n📱 *${otp}* (OTP)\n\nStay plugged in!`,
  (otp) => `🎛️ *Control Panel Access*\n\n🔓 **OVERRIDE CODE:**\n📱 *${otp}* (OTP)\n\nTake the controls!`,
  (otp) => `📶 *Signal Received*\n\n📡 **TRANSMISSION:**\n📱 *${otp}* (OTP)\n\nDecoding access...`,

  // Indian Context (15)
  (otp) => `🇮🇳 *FixMyIndia Access*\n\n🪪 **CITIZEN CODE:**\n📱 *${otp}* (OTP)\n\nMaking India better, one login at a time!`,
  (otp) => `🍛 *Spicy OTP Special*\n\n🌶️ **FRESH CODE:**\n📱 *${otp}* (OTP)\n\nHot like Delhi summer!`,
  (otp) => `☕ *Chai Break Code*\n\n🫖 **LOGIN CHAI:**\n📱 *${otp}* (OTP)\n\nBest served within 5 minutes!`,
  (otp) => `🏏 *Boundary Sixer!*\n\n🎯 **WINNING SHOT:**\n📱 *${otp}* (OTP)\n\nScore: You-1, Hackers-0!`,
  (otp) => `🎶 *Bollywood Entry*\n\n🎬 **ENTRY CODE:**\n📱 *${otp}* (OTP)\n\nDrama, romance, and secure login!`,
  (otp) => `🚂 *Local Train Pass*\n\n🎫 **FAST TRACK:**\n📱 *${otp}* (OTP)\n\nNext stop: FixMyIndia dashboard!`,
  (otp) => `🪷 *Lotus Bloom Code*\n\n🌸 **PEACEFUL ACCESS:**\n📱 *${otp}* (OTP)\n\nBlossoming security!`,
  (otp) => `🎪 *Dance of Democracy*\n\n🗳️ **YOUR VOTE:**\n📱 *${otp}* (OTP)\n\nYour secure choice!`,
  (otp) => `🕌 *Temple Bell Ring*\n\n🔔 **SACRED CODE:**\n📱 *${otp}* (OTP)\n\nPure and secure!`,
  (otp) => `🎭 *Rangoli Design*\n\n🎨 **COLORFUL ACCESS:**\n📱 *${otp}* (OTP)\n\nBeautifully temporary!`,
  (otp) => `🐅 *Tiger Strength*\n\n🐯 **POWERFUL CODE:**\n📱 *${otp}* (OTP)\n\nRoyal Bengal security!`,
  (otp) => `🌅 *Gateway of India*\n\n🏛️ **HISTORIC ACCESS:**\n📱 *${otp}* (OTP)\n\nGateway to service!`,
  (otp) => `📿 *Rudraksha Protection*\n\n🙏 **DIVINE CODE:**\n📱 *${otp}* (OTP)\n\nBlessed and secure!`,
  (otp) => `🎺 *Shehnai Melody*\n\n🎵 **CELEBRATION CODE:**\n📱 *${otp}* (OTP)\n\nJoyful access!`,
  (otp) => `🌊 *Ganga Flow*\n\n💧 **FLOWING ACCESS:**\n📱 *${otp}* (OTP)\n\nPure and continuous!`,

  // Superhero & Fantasy (10)
  (otp) => `🦸 *Superhero Identity*\n\n🦸‍♂️ **SECRET CODE:**\n📱 *${otp}* (OTP)\n\nWith great OTP comes great responsibility!`,
  (otp) => `🧙 *Wizard's Spell*\n\n✨ **MAGIC WORDS:**\n📱 *${otp}* (OTP)\n\nAbracadabra, you're logged in!`,
  (otp) => `👑 *Royal Decree*\n\n🏰 **KINGDOM ACCESS:**\n📱 *${otp}* (OTP)\n\nBy order of the Security King!`,
  (otp) => `🦹 *Villain Stopper*\n\n🛡️ **ANTI-HACK CODE:**\n📱 *${otp}* (OTP)\n\nNot today, digital villains!`,
  (otp) => `🧚 *Fairy Dust Code*\n\n✨ **MAGIC SPARKLES:**\n📱 *${otp}* (OTP)\n\nPixie-approved security!`,
  (otp) => `⚔️ *Knight's Shield*\n\n🛡️ **ARMOR CODE:**\n📱 *${otp}* (OTP)\n\nProtecting your digital kingdom!`,
  (otp) => `🧝 *Elven Wisdom*\n\n🧝‍♀️ **ANCIENT CODE:**\n📱 *${otp}* (OTP)\n\nThousands of years of security knowledge!`,
  (otp) => `🐉 *Dragon Fire*\n\n🔥 **FIERY ACCESS:**\n📱 *${otp}* (OTP)\n\nToo hot for hackers to handle!`,
  (otp) => `👽 *Alien Transmission*\n\n🛸 **UNIVERSAL CODE:**\n📱 *${otp}* (OTP)\n\nBeamed from security planet!`,
  (otp) => `🧞 *Genie's Wish*\n\n🪔 **THREE-DIGIT WISH:**\n📱 *${otp}* (OTP)\n\nYour wish for access is granted!`,

  // Food & Cooking (10)
  (otp) => `🍪 *Fresh from Oven*\n\n🍪 **WARM COOKIE CODE:**\n📱 *${otp}* (OTP)\n\nBaked with security love!`,
  (otp) => `🍕 *Pizza Delivery*\n\n🍕 **HOT & FRESH CODE:**\n📱 *${otp}* (OTP)\n\nDelivery in 5 minutes or less!`,
  (otp) => `🍣 *Sushi Special*\n\n🍣 **ROLLED CODE:**\n📱 *${otp}* (OTP)\n\nFresh digital delight!`,
  (otp) => `🍦 *Ice Cream Code*\n\n🍦 **SWEET ACCESS:**\n📱 *${otp}* (OTP)\n\nMelts if not used quickly!`,
  (otp) => `☕ *Barista Special*\n\n☕ **ARTISAN OTP:**\n📱 *${otp}* (OTP)\n\nBrewed to perfection!`,
  (otp) => `🍫 *Chocolate Treat*\n\n🍫 **SWEET SECURITY:**\n📱 *${otp}* (OTP)\n\nToo good to share!`,
  (otp) => `🧁 *Cupcake Code*\n\n🧁 **FROSTED ACCESS:**\n📱 *${otp}* (OTP)\n\nSprinkled with security!`,
  (otp) => `🍜 *Ramen Bowl*\n\n🍜 **STEAMY ACCESS:**\n📱 *${otp}* (OTP)\n\nNoodles of protection!`,
  (otp) => `🍇 *Fruit Basket*\n\n🍇 **FRESH PICK:**\n📱 *${otp}* (OTP)\n\nVitamin-Secure!`,
  (otp) => `🧀 *Cheese Wheel*\n\n🧀 **AGED TO PERFECTION:**\n📱 *${otp}* (OTP)\n\nGouda security!`,

  // Nature & Animals (10)
  (otp) => `🐆 *Cheetah Speed*\n\n🐆 **FAST ACCESS:**\n📱 *${otp}* (OTP)\n\nFaster than a speeding cheetah!`,
  (otp) => `🌊 *Ocean Wave*\n\n🌊 **FLUID CODE:**\n📱 *${otp}* (OTP)\n\nRide the wave of security!`,
  (otp) => `🌳 *Ancient Tree*\n\n🌳 **ROOTED ACCESS:**\n📱 *${otp}* (OTP)\n\nStrong and secure!`,
  (otp) => `🦋 *Butterfly Wings*\n\n🦋 **DELICATE CODE:**\n📱 *${otp}* (OTP)\n\nBeautifully temporary!`,
  (otp) => `🌋 *Volcano Power*\n\n🌋 **ERUPTING ACCESS:**\n📱 *${otp}* (OTP)\n\nToo hot for intruders!`,
  (otp) => `🦅 *Eagle Vision*\n\n🦅 **SHARP-EYED CODE:**\n📱 *${otp}* (OTP)\n\nSees all threats!`,
  (otp) => `🐘 *Elephant Memory*\n\n🐘 **NEVER FORGETS:**\n📱 *${otp}* (OTP)\n\nBut you should after use!`,
  (otp) => `🌵 *Cactus Defense*\n\n🌵 **PRICKLY SECURITY:**\n📱 *${otp}* (OTP)\n\nHands off, hackers!`,
  (otp) => `🌀 *Whirlwind Access*\n\n🌀 **SPINNING CODE:**\n📱 *${otp}* (OTP)\n\nToo fast to catch!`,
  (otp) => `🌈 *Rainbow Bridge*\n\n🌈 **COLORFUL ACCESS:**\n📱 *${otp}* (OTP)\n\nPot of security at the end!`,

  // Sports & Games (10)
  (otp) => `🎯 *Bullseye!*\n\n🎯 **DIRECT HIT:**\n📱 *${otp}* (OTP)\n\nPerfect score for login!`,
  (otp) => `🎮 *Game Level Up!*\n\n🎮 **ACHIEVEMENT:**\n📱 *${otp}* (OTP)\n\n+100 Security Points!`,
  (otp) => `♟️ *Chess Move*\n\n♟️ **CHECKMATE CODE:**\n📱 *${otp}* (OTP)\n\nStrategic access!`,
  (otp) => `⚽ *Goal! Goal! Goal!*\n\n⚽ **WINNING SHOT:**\n📱 *${otp}* (OTP)\n\nScore: Access 1, Hackers 0`,
  (otp) => `🎳 *Strike!*\n\n🎳 **PERFECT ROLL:**\n📱 *${otp}* (OTP)\n\nKnocking down login barriers!`,
  (otp) => `🏓 *Ping Pong Rally*\n\n🏓 **FAST EXCHANGE:**\n📱 *${otp}* (OTP)\n\nBack and forth to security!`,
  (otp) => `🎲 *Lucky Roll*\n\n🎲 **DICE RESULT:**\n📱 *${otp}* (OTP)\n\nJackpot access!`,
  (otp) => `🥋 *Karate Chop*\n\n🥋 **SECURITY MOVE:**\n📱 *${otp}* (OTP)\n\nHi-ya! Access granted!`,
  (otp) => `🤸 *Gymnastic Flip*\n\n🤸 **PERFECT LANDING:**\n📱 *${otp}* (OTP)\n\n10/10 for security!`,
  (otp) => `⛳ *Hole in One!*\n\n⛳ **GOLF SUCCESS:**\n📱 *${otp}* (OTP)\n\nStraight to the login hole!`,

  // Music & Arts (10)
  (otp) => `🎵 *Symphony of Security*\n\n🎵 **PERFECT CHORD:**\n📱 *${otp}* (OTP)\n\nMusic to our security ears!`,
  (otp) => `🎨 *Masterpiece Code*\n\n🎨 **ARTIST'S SECRET:**\n📱 *${otp}* (OTP)\n\nPriceless access!`,
  (otp) => `🎭 *Theater Access*\n\n🎭 **BACKSTAGE PASS:**\n📱 *${otp}* (OTP)\n\nStar performance awaits!`,
  (otp) => `🎬 *Hollywood Blockbuster*\n\n🎬 **STARRING CODE:**\n📱 *${otp}* (OTP)\n\n"A story of secure access"`,
  (otp) => `💃 *Dance Move*\n\n💃 **STEP SEQUENCE:**\n📱 *${otp}* (OTP)\n\nDance your way to access!`,
  (otp) => `🎸 *Rock Star Access*\n\n🎸 **BACKSTAGE CODE:**\n📱 *${otp}* (OTP)\n\nSecurity rock concert!`,
  (otp) => `🎻 *Violin Solo*\n\n🎻 **SWEET MELODY:**\n📱 *${otp}* (OTP)\n\nHarmonious access!`,
  (otp) => `🎪 *Circus Act*\n\n🎪 **MAGICAL TRICK:**\n📱 *${otp}* (OTP)\n\nNow you see it, soon you won't!`,
  (otp) => `📖 *Storybook Code*\n\n📖 **CHAPTER ACCESS:**\n📱 *${otp}* (OTP)\n\nPage turner of security!`,
  (otp) => `🎤 *Karaoke Night*\n\n🎤 **YOUR SOLO:**\n📱 *${otp}* (OTP)\n\nSing it proud, keep it secret!`,

  // Science & Space (10)
  (otp) => `🧪 *Lab Experiment*\n\n🧪 **CHEMICAL FORMULA:**\n📱 *${otp}* (OTP)\n\nReaction: Access + Security!`,
  (otp) => `🪐 *Planetary Alignment*\n\n🪐 **COSMIC CODE:**\n📱 *${otp}* (OTP)\n\nStars aligned for your access!`,
  (otp) => `🔭 *Telescope Focus*\n\n🔭 **DISTANT ACCESS:**\n📱 *${otp}* (OTP)\n\nBringing security closer!`,
  (otp) => `⚛️ *Atomic Structure*\n\n⚛️ **ELEMENT:**\n📱 *${otp}* (OTP)\n\nBuilding blocks of security!`,
  (otp) => `🌌 *Black Hole Access*\n\n🌌 **SINGULARITY CODE:**\n📱 *${otp}* (OTP)\n\nNothing escapes this security!`,
  (otp) => `🧬 *DNA Sequence*\n\n🧬 **GENETIC CODE:**\n📱 *${otp}* (OTP)\n\nUniquely yours!`,
  (otp) => `🌀 *Quantum State*\n\n🌀 **SUPERPOSITION:**\n📱 *${otp}* (OTP)\n\nSecure until observed!`,
  (otp) => `☄️ *Meteor Shower*\n\n☄️ **FALLING STARS:**\n📱 *${otp}* (OTP)\n\nWish upon this secure star!`,
  (otp) => `👨‍🚀 *Astronaut Log*\n\n👨‍🚀 **SPACE STATION CODE:**\n📱 *${otp}* (OTP)\n\nGround control to secure user!`,
  (otp) => `⚡ *Tesla Coil*\n\n⚡ **ELECTRIC ACCESS:**\n📱 *${otp}* (OTP)\n\nShocking security!`,

  // Travel & Adventure (10)
  (otp) => `🗺️ *Treasure Map*\n\n🗺️ **X MARKS:**\n📱 *${otp}* (OTP)\n\nTreasure: Secure access!`,
  (otp) => `🚁 *Helicopter Rescue*\n\n🚁 **EXTRACTION CODE:**\n📱 *${otp}* (OTP)\n\nMission: Secure login!`,
  (otp) => `🏔️ *Mountain Summit*\n\n🏔️ **PEAK ACCESS:**\n📱 *${otp}* (OTP)\n\nThe view is worth it!`,
  (otp) => `🛶 *River Rapids*\n\n🛶 **RAPID ACCESS:**\n📱 *${otp}* (OTP)\n\nHold on tight!`,
  (otp) => `🏰 *Castle Drawbridge*\n\n🏰 **ENTRANCE CODE:**\n📱 *${otp}* (OTP)\n\nLowering for royalty!`,
  (otp) => `🚂 *Express Train*\n\n🚂 **TICKET NUMBER:**\n📱 *${otp}* (OTP)\n\nNext stop: Securityville!`,
  (otp) => `✈️ *Flight Takeoff*\n\n✈️ **BOARDING PASS:**\n📱 *${otp}* (OTP)\n\nCleared for login!`,
  (otp) => `🚢 *Cruise Ship*\n\n🚢 **CABIN NUMBER:**\n📱 *${otp}* (OTP)\n\nBon voyage to access!`,
  (otp) => `🏕️ *Camping Trip*\n\n🏕️ **CAMPSITE CODE:**\n📱 *${otp}* (OTP)\n\nSecure under the stars!`,
  (otp) => `🗿 *Ancient Ruins*\n\n🗿 **HISTORIC CODE:**\n📱 *${otp}* (OTP)\n\nUnlocking ancient security!`,

  // Time & History (5)
  (otp) => `⏳ *Hourglass Flip*\n\n⏳ **SANDS OF TIME:**\n📱 *${otp}* (OTP)\n\nLimited time offer!`,
  (otp) => `🏛️ *Roman Empire*\n\n🏛️ **SENATE ACCESS:**\n📱 *${otp}* (OTP)\n\nAll roads lead to security!`,
  (otp) => `🦕 *Dinosaur Era*\n\n🦕 **PREHISTORIC CODE:**\n📱 *${otp}* (OTP)\n\nAncient but effective!`,
  (otp) => `⚔️ *Medieval Times*\n\n⚔️ **KNIGHT'S CODE:**\n📱 *${otp}* (OTP)\n\nProtecting your digital castle!`,
  (otp) => `🔔 *Bell Tower*\n\n🔔 **RINGING CODE:**\n📱 *${otp}* (OTP)\n\nAnnouncing your secure access!`
];

const OTP_WARNINGS = [
  // Direct & Serious (15)
  `🚨 *RED ALERT: OTP SECURITY*\n❌ This code is yours alone! Sharing = digital identity theft\n🛡️ FixMyIndia staff NEVER ask for OTPs - anyone who does is an imposter!\n👮 Report anyone asking for this code immediately`,
  
  `🕵️ *SECURITY BRIEFING*\n⚠️ Threat detected: Social engineers may contact you\n✅ Defense protocol: OTP = Eyes only, mouth closed\n🎯 Remember: Your vigilance is our strongest firewall`,
  
  `🔒 *DIGITAL FORTRESS RULES*\n1. OTP = Your personal key to the kingdom\n2. No sharing with knights, squires, or dragons\n3. The king (FixMyIndia) never asks for your key\n4. Guards (our team) only watch, never ask`,
  
  `🤖 *ROBOTIC PROTOCOL ENGAGED*\nCOMMAND: PROTECT OTP AT ALL COSTS\nTHREAT: Humanoid entities requesting code\nRESPONSE: "ERROR 403: ACCESS DENIED"\nNOTE: Organic FixMyIndia units are programmed to NEVER ask`,
  
  `🎭 *THEATER OF SECURITY*\nACT I: You receive OTP\nACT II: Villain asks for OTP\nACT III: You say "Nice try!"\nFINALE: You login securely, villain gets nothing\n🎬 Starring: You as the Security Hero!`,
  
  `🏦 *BANK VAULT ANALOGY*\nYour OTP is like a vault combination:\n• Only you know it\n• Bank manager (FixMyIndia) never asks\n• Anyone asking is trying to rob you\n• Combination changes every 5 minutes`,
  
  `🧠 *PSYCHOLOGY OF SCAMS*\nScammers play on:\n• Urgency ("Quick, give me OTP!")\n• Authority ("I'm from support!")\n• Helpfulness ("Let me help you!")\n💡 Reality: We never rush, never ask, never need your OTP`,
  
  `🚓 *POLICE NOTICE*\nWANTED: Information about OTP askers\nCRIME: Digital impersonation\nREWARD: Continued account security\nNOTE: Legitimate officers (FixMyIndia) show badge by NOT asking for OTP`,
  
  `🌐 *INTERNET LAW 101*\nArticle 1: Your OTP = Your property\nArticle 2: Unauthorized asking = Digital trespassing\nArticle 3: FixMyIndia exempt from asking (constitutionally)\nArticle 4: You have right to remain silent about OTP`,
  
  `⚖️ *COURT IS IN SESSION*\nCase: OTP vs. Suspicious Request\nVerdict: OTP wins when kept secret\nSentence: Digital freedom for you\nJudge's note: FixMyIndia is prosecution witness, never defendant`,
  
  `🛡️ *KNIGHT'S OATH*\n"I swear to protect this OTP\nFrom foes both seen and unseen\nTo never speak its numbers aloud\nAnd to question any who ask for it\nSo help me, Digital Gods"`,
  
  `🔐 *LOCKSMITH'S ADVICE*\n"A good lock (OTP) is useless\nIf you give the key (code) to strangers\nEven if they wear uniforms (claim to be us)\nKeep the key in your pocket (memory)\nAnd change it often (every 5 mins)"`,
  
  `👨‍✈️ *FLIGHT SECURITY*\n"Ladies and gentlemen,\nThis is your security captain speaking.\nPlease keep your OTP fastened securely.\nIn event of suspicious requests,\nRemain calm and ignore completely.\nWe (FixMyIndia) will never ask for it."`,
  
  `🎓 *SECURITY UNIVERSITY*\nClass: OTP Protection 101\nProfessor: You (already enrolled)\nTextbook: This message\nExam: Real-life scam attempts\nPassing grade: 100% silence about OTP`,
  
  `🏥 *MEDICAL WARNING*\nSYMPTOMS of OTP sharing:\n• Identity theft\n• Financial loss\n• Digital distress\nPRESCRIPTION: Absolute secrecy\nDOCTOR'S NOTE: FixMyIndia is vaccine, not virus`,

  // Funny & Engaging (20)
  `🤫 *SHHH... OTP SECRETS*\nThis OTP is more confidential than:\n• What you really think about meetings\n• Your search history\n• That one photo from 2012\n• Your mom's WiFi password\nKeep it that way!`,
  
  `🍪 *COOKIE MONSTER RULES*\n"Me love cookies (OTPs)!\nBut me only eat MY cookies!\nYou only use YOUR OTP!\nSharing cookies bad!\nOm nom nom secure login!"`,
  
  `🐱 *CAT-LIKE SECURITY*\n"Cats have 9 lives, your OTP has 1 chance\nCats are curious, but NOT about sharing OTP\nIf a human asks for your OTP:\n1. Hiss\n2. Arch back\n3. Ignore completely\n4. Take nap (you earned it)"`,
  
  `👽 *ALIEN TRANSMISSION*\n"Greetings Earthling!\nWe observe your OTP security protocols.\nWe (FixMyIndia) will never probe for your code.\nOther aliens (scammers) might try.\nResistance is not futile - it's essential!\nPeace and firewalls"`,
  
  `🧙 *WIZARD'S PROPHECY*\n"I foresee... a code... numbers six...\nIt shall appear... then disappear...\nBeware the dark wizards who ask for it!\nFor they seek to breach thy digital castle!\nThe light wizards (FixMyIndia) never ask!\nSo sayeth the security oracle!"`,
  
  `🎮 *GAME CHEAT CODES*\n"↑ ↑ ↓ ↓ ← → ← → B A\nJust kidding! That's for old games.\nFor security games: ${Math.floor(Math.random()*900000)+100000}\nWait... that's YOUR code! Don't share!\nHigh score: Your secure account"`,
  
  `🏆 *OLYMPIC SECURITY*\n"Gold Medal Event: OTP Protection\nContestants: You vs. Scammers\nYour move: Silence\nTheir move: Asking for code\nJudges: FixMyIndia (we never ask!)\nResult: You win every time!"`,
  
  `🎪 *CIRCUS ANNOUNCEMENT*\n"Ladies and gentlemen!\nSee the Amazing Vanishing OTP!\nWatch as users NEVER share it!\nGasp as scammers get NOTHING!\nAll without FixMyIndia asking once!\nIt's the greatest show on digital earth!"`,
  
  `👶 *BABY'S FIRST OTP*\n"Goo goo gaa gaa (Translation:)\nThis OTP is mine!\nNo share with others!\nFixMyIndia no ask!\nOnly me type it!\nNow nap time after secure login!"`,
  
  `🦜 *PARROT TRAINING*\n"Pretty bird want OTP? NO!\nPretty bird say: 'Mine! Mine!'\nPretty bird never repeat OTP!\nEven if cracker offered!\nFixMyIndia never teach bird to ask!\nSquawk securely!"`,
  
  `🧛 *VAMPIRE RULES*\n"Listen, child of the night:\nOTP is like sunlight - deadly if shared\nWe (FixMyIndia) never thirst for your code\nOther vampires (scammers) might\nWear garlic (skepticism) when asked\nYour digital coffin remains locked"`,
  
  `🏴‍☠️ *PIRATE'S CODE*\n"Yarrr! Here be the rules:\n1. OTP be buried treasure\n2. Only ye know the map (this message)\n3. Scallywags may pretend to be captain (us)\n4. True captain (FixMyIndia) never asks!\n5. Walk the plank if ye share!\nYarrr harrr!"`,
  
  `🤵 *BUTLER'S MANNER*\n"Good day, Sir/Madam.\nYour OTP, as requested.\nA gentle reminder:\nOne does not discuss OTPs in polite company.\nEven if the company claims to be us.\nWe shall never ask - it would be improper.\nCarry on."`,
  
  `👨‍🍳 *CHEF'S SPECIAL*\n"Today's special: Secure Login\nSecret ingredient: **${Math.floor(Math.random()*900000)+100000}**\nOops! That's YOUR secret ingredient!\nDon't put it in the cookbook!\nOther chefs (scammers) will steal!\nFixMyIndia kitchen never asks for recipes!"`,
  
  `🚕 *TAXI DRIVER WISDOM*\n"Hey, I've been driving 30 years.\nSeen it all. Heard it all.\nOne thing? Never share OTP.\nNot with family. Not with 'support'.\nNot even with me!\nFixMyIndia? We're the honest garage - never ask!\nNow, where to? Security Town!"`,
  
  `🎤 *RAP BATTLE*\n"Yo! Check the mic, one two!\nThis OTP is just for you!\nScammers try to play it cool!\nBut they break the golden rule!\nFixMyIndia never asks, that's fact!\nKeep it secret, that's the act!\nDrop the mic, login's back!"`,
  
  `🕺 *DISCO FEVER*\n"Stayin' alive! Stayin' alive!\nWith OTP security jive!\nNo sharing with the hustle crowd!\nSay it loud, say it proud!\nFixMyIndia's on the dance floor too!\nBut we never ask for code from you!\nAh ha ha ha stayin' secure!"`,
  
  `🧘 *ZEN OF OTP*\n"Breathe in... breathe out...\nThe OTP comes... the OTP goes...\nQuestions about it come...\nBut like clouds, they pass...\nFixMyIndia sits in silence...\nNever asking, never needing...\nBe the mountain, unmoved by requests...\nOm..."`,
  
  `👻 *GHOST PROTOCOL*\n"Boo! Did I scare you?\nGood! Remember that fear when asked for OTP!\nReal ghosts (FixMyIndia) float silently!\nFake ghosts (scammers) rattle chains for code!\nHaunt your login securely!\nWe're friendly ghosts - never ask!"`,
  
  `🦸 *SUPERHERO LOG*\n"LOG ENTRY ${new Date().getDate()}${new Date().getMonth()+1}\nCrisis: Login required\nTool: Secret OTP\nThreat: Code-stealing villains\nAllies: FixMyIndia (don't ask for tools!)\nMission: Type fast, share never\nStatus: India's security protected again!"`,

  // Cultural & Localized (10)
  `🇮🇳 *DESI DAD ADVICE*\n"Beta, listen carefully:\n1. OTP apna hai, share mat karna\n2. FixMyIndia wale kabhi nahi mangte\n3. Koi bole 'support', bolna 'nahi!'\n4. 5 minute mein expire ho jayega\n5. Phir bhi share mat karna!\nSamjha? Achha beta."`,
  
  `🪆 *RUSSIAN DOLL SECURITY*\n"Like matryoshka dolls:\nOuter layer: Your phone\nMiddle layer: This message\nInner layer: Your OTP\nInnermost: Your account\nScammers want all layers!\nFixMyIndia admires from outside - never opens!"`,
  
  `🗼 *FRENCH ELEGANCE*\n"Mon dieu! Your OTP has arrived!\nC'est magnifique! C'est secret!\nFixMyIndia? Nous ne demandons jamais!\nImposteurs? Ils sont des philistins!\nGardez-le comme un secret d'amour!\nAu revoir et bonne sécurité!"`,
  
  `🎌 *JAPANESE PRECISION*\n"Your OTP, perfectly formed:\n• Temporary (5 minutes)\n• Precise (6 digits)\n• Personal (only yours)\n• Protected (never shared)\nFixMyIndia practices wa (harmony)\nBy never disturbing your code\nArigatō for your security"`,
  
  `🇮🇹 *ITALIAN DRAMA*\n"Mamma mia! The OTP!\nIt's-a beautiful! It's-a secret!\nFixMyIndia? We never-a ask!\nImposters? They make-a me cry!\nKeep it like nonna's recipe!\nBellissimo! Secure! Fantastico!\nNow go, login with passion!"`,
  
  `🐼 *CHINESE WISDOM*\n"OTP like bamboo:\n• Strong but flexible\n• Grows fast (appears quickly)\n• Useful but personal\n• FixMyIndia is panda - peaceful, never takes bamboo\n• Scammers are hungry dragons - feed them silence\n安全第一! (Safety first!)"`,
  
  `⚓ *BRITISH RESERVE*\n"I say, old chap!\nYour OTP has arrived.\nTerribly sorry if anyone asks for it.\nBad form, that.\nFixMyIndia? We'd rather take tea.\nNever discuss codes in public.\nCarry on, and keep a stiff upper lip!\nJolly good security!"`,
  
  `🌵 *AUSTRALIAN OUTBACK*\n"G'day mate! OTP's here!\nFair dinkum secret, this one!\nFixMyIndia? We're true blue - never ask!\nScammers? As useful as a screen door on a submarine!\nKeep it closer than a kangaroo joey!\nNo worries, she'll be right!\nGood on ya for security!"`,
  
  `🕍 *MIDDLE EASTERN HOSPITALITY*\n"Ahlan wa sahlan! Your OTP!\nIt's a gift - but only for you!\nFixMyIndia? We offer tea, not requests!\nImposters? They have no honor!\nKeep it like family treasure!\nMa'a as-salama and secure login!"`,
  
  `🌮 *MEXICAN FIESTA*\n"¡Ay caramba! ¡El OTP!\n¡Es una fiesta de seguridad!\nFixMyIndia? ¡Nunca pedimos!\n¡Los estafadores? ¡No bueno!\n¡Guárdalo como el último taco!\n¡Arriba, abajo, al centro, pa' dentro de seguridad!\n¡Olé!"`,

  // Seasonal & Holiday (10)
  `🎄 *CHRISTMAS SECURITY*\n"Ho ho ho! OTP delivered!\nIt's the gift that keeps on giving (access)!\nFixMyIndia elves never peek at gifts!\nGrinch-scammers might try!\nKeep it wrapped until login!\nMerry Secure-mas!\n🎁 = Your account access"`,
  
  `🎃 *HALLOWEEN SCARE*\n"Boo! Your OTP is spooky secret!\nTrick: Anyone asking for it\nTreat: You keeping it secret\nFixMyIndia? Friendly ghosts - never haunt for code!\nWear your skepticism costume!\nHappy Secure-oween!"`,
  
  `🎆 *NEW YEAR SECURITY*\n"10... 9... 8... 7...\n6 digits... 5 minutes...\n4 your eyes only...\n3... 2... 1...\nHappy Secure New Year!\nFixMyIndia resolution: Never ask for OTP!\nYour resolution: Never share!\nCheers to security!"`,
  
  `💘 *VALENTINE'S SECURITY*\n"Roses are red,\nOTP is temporary,\nFixMyIndia never asks,\nYour security is legendary!\nThis code loves only you,\nShare it with no other,\nNot even your mother!\nHappy Secure Valentine's!"`,
  
  `🐇 *EASTER SECURITY*\n"Hop hop! OTP egg found!\nDon't share where it's hidden!\nFixMyIndia bunnies never ask for eggs!\nFox-scammers might!\nKeep it in your basket (memory)!\nHappy Secure Easter!\nYour account: Perfectly protected!"`,
  
  `🎓 *GRADUATION SECURITY*\n"Congratulations! OTP Class of ${new Date().getFullYear()}!\nMajor: Security Studies\nHonors: Summa Cum Secrecy\nFixMyIndia faculty never asks for thesis (OTP)!\nWalk securely across the digital stage!\nCap, gown, and protected account!"`,
  
  `🏖️ *SUMMER VACATION*\n"Beach ready? So is your OTP!\nSunscreen: Skepticism\nSwimsuit: Privacy\nBeach towel: This message\nFixMyIndia lifeguards: Never ask for your stuff!\nShark-scammers circle - don't feed them!\nSecure summer vibes!"`,
  
  `🍂 *AUTUMN SECURITY*\n"Leaves fall, OTP appears!\nCrisp like autumn air!\nFixMyIndia never rakes up your code!\nSquirrel-scammers hoard - don't give!\nCozy up with secure login!\nPumpkin spice and everything protected!"`,
  
  `❄️ *WINTER SECURITY*\n"Brrr! OTP delivered warm!\nMelt scammers with cold silence!\nFixMyIndia snowmen never ask for code!\nIce (skepticism) on requests!\nSnug login with security blanket!\nWinter wonderland of protection!"`,
  
  `🎉 *BIRTHDAY SECURITY*\n"Happy Login Day! Your OTP gift!\nMake a wish (for access), don't tell!\nFixMyIndia never asks for birthday presents!\nClown-scammers might!\nBlow out skepticism candles!\nMany returns of secure days!"`,

  // Tech & Future (10)
  `🤖 *YEAR 2050 TRANSMISSION*\n"Greetings past-human from ${new Date().getFullYear()}\nHistorical note: OTPs were primitive but effective\nKey fact: FixMyIndia-${new Date().getFullYear()} never asked\nWarning: Time-traveling scammers exist\nPreserve your digital timeline!\nEnd transmission"`,
  
  `🚀 *MARS COLONY UPDATE*\n"Earthling, your OTP received on Mars!\nInterplanetary rule: Code stays with origin planet!\nFixMyIndia Mars base: Never asks for Earth codes!\nAlien-scammers: Definitely not from us!\nKeep terra firma secure!\nOver and out, rover style!"`,
  
  `👾 *CYBERPUNK 2077*\n"Wake up, samurai.\nYou've got an OTP to protect.\nFixMyIndia corp: Clean, never data-mines.\nNetrunners asking? Probably malware.\nYour cyber-deck, your code.\nKeep the city (account) secure.\nChoom."`,
  
  `🤖 *AI RISING*\n"01001000 01100101 01101100 01101100 01101111\nTranslation: Hello human.\nYour OTP: **${Math.floor(Math.random()*900000)+100000}**\nOops. Human emotion: 'Oops'.\nFixMyIndia AI: Programmed to never ask.\nOther AI: Might not be friendly.\nConclusion: Organic secrecy optimal.\nEnd communication."`,
  
  `🦠 *PANDEMIC PARALLEL*\n"PPE for your account: OTP!\nSocial distancing: From code-requests!\nFixMyIndia: Never coughs up requests!\nScammers: Super-spreaders of insecurity!\nVaccine: Skepticism + Secrecy!\nHerd immunity: When no one shares!\nStay safe, stay secure!"`,
  
  `🌍 *CLIMATE CHANGE*\n"Your OTP: Small but powerful change!\nFixMyIndia: Carbon-neutral requests (zero!)\nScammer pollution: High insecurity emissions!\nGreen solution: Recycle skepticism!\nSustainable security: Never sharing!\nSave the digital planet!"`,
  
  `📈 *ECONOMIC ADVICE*\n"OTP: High-value digital currency!\nFixMyIndia Bank: Never asks for deposits!\nScammer investors: Pyramid scheme!\nYour portfolio: 100% security!\nMarket tip: Hold OTP, never sell!\nBullish on your protection!"`,
  
  `🎮 *METAVERSE RULES*\n"Welcome to Secure-Verse!\nYour avatar's OTP: Priceless!\nFixMyIndia NPCs: Programmed to never ask!\nGriefers: Definitely ask - ignore!\nDigital asset: Your account!\nKeep it in your wallet (brain)!\nGame on securely!"`,
  
  `🧬 *GENETIC CODE*\n"OTP sequence: Unique to you!\nFixMyIndia lab: Studies security, never samples!\nClone-scammers: Want your sequence!\nDouble helix of protection: Skepticism + Secrecy!\nEvolutionary advantage: Not sharing!\nSurvival of the most secure!"`,
  
  `⚡ *ENERGY CRISIS*\n"OTP: Pure digital energy!\nFixMyIndia grid: Generates, never drains!\nScammer blackouts: Try to steal power!\nRenewable security: Infinite skepticism!\nPower saving tip: Don't share current!\nKeep your account lit!"`
];

const SIGN_OFFS = [
  "🇮🇳 Jai Hind, Jai Secure!",
  "🔐 Locked, loaded, and logged in!",
  "💪 Stay secure, citizen!",
  "🚀 To infinity and secure login!",
  "🛡️ Your digital knight in shining armor!",
  "🎯 Bullseye on security!",
  "✨ Magic of protection!",
  "⚡ Fast and secure!",
  "🌅 New dawn of digital safety!",
  "🏆 Champion of security!",
  "🧠 Smart and secure!",
  "💫 Stellar protection!",
  "🎪 Security circus in town!",
  "🍛 Spicy security served hot!",
  "☕ Security with a side of chai!",
  "🎮 Game over for hackers!",
  "🎵 Symphony of safety!",
  "🎨 Masterpiece of protection!",
  "🏔️ Peak security achieved!",
  "🌊 Riding the secure wave!"
];

// Helper function to add signature
function addSignature() {
  const signatures = [
    "\n_– FixMyIndia Security Team_",
    "\n_Keeping India secure, one login at a time._",
    "\n_Your security is our priority._",
    "\n_Digital India, Secure India._",
    "\n_Powered by citizen vigilance._",
    "\n_Protecting your digital footprint._",
    "\n_Together for a safer India._",
    "\n_Security never sleeps._",
    "\n_Guardians of your digital identity._",
    "\n_Building trust, one OTP at a time._"
  ];
  return signatures[Math.floor(Math.random() * signatures.length)];
}

// ---------- socket bootstrap ----------

async function startSocket() {
  const row = await getOrCreateSessionRow();

  // If we explicitly want a fresh pairing, clear auth
  if (row.status === 'needs_pairing') {
    const authPath = path.join(process.cwd(), 'wa-auth');
    try {
      fs.rmSync(authPath, { recursive: true, force: true });
      log.info({ mod: 'whatsapp' }, 'Cleared wa-auth because status=needs_pairing');
    } catch (e) {
      log.error({ mod: 'whatsapp' }, 'Failed to clear wa-auth:', e);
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
      log.info({ mod: 'whatsapp' }, 'New WhatsApp QR received (length):', qr.length);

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
      log.info({ mod: 'whatsapp' }, 'WhatsApp connected (socket open)');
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

      log.info({ mod: 'whatsapp' }, 'WhatsApp disconnected:', statusCode, reasonText);

      sock.isConnected = false;
      let newStatus = 'disconnected';

      if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
        newStatus = 'needs_pairing';
        log.info({ mod: 'whatsapp' }, 'Marking WhatsApp session as needs_pairing (401/loggedOut)');
      }

      if (statusCode === 408) {
        newStatus = 'needs_pairing';
        log.info({ mod: 'whatsapp' }, 'Marking WhatsApp session as needs_pairing (QR timed out)');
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
        log.info({ mod: 'whatsapp' }, 'Reconnecting WhatsApp in 5s...');
        setTimeout(() => {
          startSocket().catch((e) => log.error({ mod: 'whatsapp' }, 'async error', e));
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
      log.info({ mod: 'whatsapp' },
        'WhatsApp init: status is',
        row.status,
        '- waiting for admin reset/pair'
      );
    }
  } catch (err) {
    log.error({ mod: 'whatsapp' }, 'WhatsApp init failed:', err);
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
    log.info({ mod: 'whatsapp' }, 'Manually cleared wa-auth via admin reset');
  } catch (e) {
    log.error({ mod: 'whatsapp' }, 'Failed to clear wa-auth folder:', e);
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

// Enhanced sendOtpViaWhatsApp function
async function sendOtpViaWhatsApp(toPhone, otp) {
  const row = await getOrCreateSessionRow();

  if (!sock || !sock.isConnected || row.status !== 'connected') {
    log.info({ mod: 'whatsapp' }, 'WA not connected, cannot send OTP via WhatsApp');
    return false;
  }

  const jid = toJid(toPhone);

  // Randomly select template and warning
  const headerLine = pickRandom(OTP_TEMPLATES)(otp);
  const warningLine = pickRandom(OTP_WARNINGS);
  const signOff = pickRandom(SIGN_OFFS);
  const signature = addSignature();

  // Add time-based greeting
  const hour = new Date().getHours();
  let timeGreeting = "";
  if (hour < 12) timeGreeting = "🌅 Good morning!\n";
  else if (hour < 17) timeGreeting = "🌞 Good afternoon!\n";
  else if (hour < 21) timeGreeting = "🌇 Good evening!\n";
  else timeGreeting = "🌙 Good night!\n";

  // Add small fun fact (1 in 3 chance)
  const funFacts = [
    "💡 Did you know? This OTP is unique among 1,000,000 possibilities!",
    "🎯 Pro tip: OTPs prevent 99.9% of automated attacks!",
    "🦸 Fun fact: Your OTP is a digital superhero with a 5-minute lifespan!",
    "🔢 Math magic: 6 digits = 1,000,000 possible combinations!",
    "⏱️ Time check: You have 300 seconds of digital power!"
  ];
  const funFact = Math.random() < 0.3 ? `\n\n${pickRandom(funFacts)}` : "";

  // Construct final message
  const body = [
  `🔐 *OTP From FixMyIndia* 🔐\n\n`,
  "",
  timeGreeting + headerLine,
  "",
  warningLine,
  "",
  signOff,
  signature,
  funFact
].filter(line => line).join('\n');

  try {
    await sock.sendMessage(jid, { text: body });
    log.info({ mod: 'whatsapp' }, `OTP sent via WhatsApp with template style`);
    return true;
  } catch (err) {
    log.error({ mod: 'whatsapp' }, 'Failed to send WA OTP:', err);
    return false;
  }
}

// Optional: Add message statistics tracking
const messageStats = {
  templatesUsed: new Map(),
  warningsUsed: new Map(),
  totalSent: 0
};

// Optional enhancement: Track which templates are most engaging
function trackMessage(templateIndex, warningIndex) {
  messageStats.totalSent++;
  messageStats.templatesUsed.set(templateIndex, (messageStats.templatesUsed.get(templateIndex) || 0) + 1);
  messageStats.warningsUsed.set(warningIndex, (messageStats.warningsUsed.get(warningIndex) || 0) + 1);
}

// Optional: Get stats function
function getMessageStats() {
  return {
    totalSent: messageStats.totalSent,
    uniqueTemplatesUsed: messageStats.templatesUsed.size,
    uniqueWarningsUsed: messageStats.warningsUsed.size,
    mostPopularTemplate: [...messageStats.templatesUsed.entries()].sort((a,b) => b[1]-a[1])[0],
    mostPopularWarning: [...messageStats.warningsUsed.entries()].sort((a,b) => b[1]-a[1])[0]
  };
}

module.exports = {
  init,
  resetSession,
  getStatus,
  getQR,
  sendOtpViaWhatsApp
};