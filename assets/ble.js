/* =====================================================================
 * MiniGameCollection · BLE 共享模块（左侧常驻菜单栏）
 * 引入方式：<script src=".../assets/ble.js"></script>（放 </body> 前）
 * 所有页面（游戏大厅 + 各小游戏）自动注入左侧 BLE 工具栏：
 *   ① BLE 连接（扫描/连接/断开，仅订阅 0xA101 通知，绝不向设备写命令）
 *   ② 拨片直连 + 指板直连 + 按键映射（拨片 A/B×上下→游戏键；指板 12×3 电平快照→按下沿→动作键；
 *      进入游戏自动套用该游戏预设，另可自定义字节条件→按键，规则存 localStorage）
 *   ③ 解析结果（noti_* 通知，分类固定槽位覆盖刷新）
 *
 * 拨片判据（对齐 C2/Neo 固件 pick_check.c，阈值见 mod_config.h）：
 *   noti_picks = [state,angle0(A,f32 LE),angle1(B,f32 LE)]；state 恒 0（bg_mirror_picks memset 后未赋值）。
 *   固件内部用校准+滤波后的 pos/vel/acc 判向：下拨 pos>8° && vel>50°/s && acc<0，
 *   上拨 pos<-8° && vel<-50° && acc>0，|pos|<8° 回零后才允许再次触发。
 *   BLE 不推送判定好的事件，故 Web 端用动态基线 + 滑动窗口速度复刻，阈值可调。
 *
 * 被动接收原理：连接后仅调用 0xA101.startNotifications()；固件主动高频推送
 *   noti_picks / noti_basic / noti_frets / noti_chord。不经 0xA103 写、不读 0xA102，
 *   无需 set_notify_param（参考 debug_tools 连接流程即只订阅通知）。
 *
 * 帧格式 TLVC：头 '$'(0x24) + 'A'(0x41 设备→APP)，
 * len_l/len_h（len_h 高 4 位 = iv 长度），IV 12B，IV 后 crc8；
 * 加密区 [taglen][tag][value] 用 key[i%k] ^ iv[i%iv] 循环 XOR；
 * 帧尾 crc16（小端，加密后计算）覆盖加密区。
 *
 * 密钥：源码不硬编码 BLE key。固定口令 liberlive（源码可见，仅作 KDF 盐，不提供保密性），
 *   侧栏只需粘贴 MGK2. 密文（WebCrypto PBKDF2 + AES-GCM 解密）；密文内含发放时间戳（加密保护，
 *   不可篡改），授权 72 小时从生成时刻起算，重复点「解锁」不续期；到期清空内存 key 与本机
 *   localStorage，必须重新找管理员要新密文。脚本无任何网络上传。
 *
 * 对外 API：
 *   window.MiniGameBLE.connected / .deviceName / .toggle()
 *   window 事件：'ble-connection-state' {connected,name}｜'ble-notice' {tag,text,bytes}（含映射命中信息）
 *   'ble-pick' {channel:'A'|'B', dir:'up'|'down', key, label}（拨片直连命中，游戏可直接订阅）
 *   window.MiniGameBLE.fretEnabled / .fretState / .fretPreset()
 *   'ble-fret' {row,col,value,key,label}（指板按键按下沿，游戏可直接订阅）
 *   'ble-strum' {row,root,bytes,source:'chord'|'event4'}（真拨弦，来自 noti_chord / noti_event(type=4)）
 *   'ble-music-info' {key,bpm,volume,battery}（来自 noti_basic，调性/BPM 节流 200ms）
 *   注意：noti_chord 仅确认 [0]=row / [2]=root，未公开的字节一律原样带出不臆造字段。
 * ===================================================================== */
'use strict';

/* ---------- 宿主 / iframe 从属模式 ----------
 * 游戏大厅把游戏页嵌在 #mgble-game-frame 里，BLE 连接始终由顶层大厅持有，
 * 避免「返回大厅」整页导航导致 GATT 连接随文档销毁而断开（Web Bluetooth 平台限制）。
 * 顶层：dispatch / fireKey 把事件与合成按键转发给 iframe；
 * iframe：检测到 frameElement → 不注入侧栏、不自行连接，只接收顶层消息并重放事件。
 * 直接单独打开游戏页时 frameElement 为空，走原有完整模式。 */
const IN_FRAME = !!(typeof window !== 'undefined' && window.frameElement);
let slaveState = { connected: false, name: '', musicInfo: {} };

/* ---------- 密钥（运行时注入）与常量 ---------- */
const KEY_STORE = 'mgble.secret.v1';
const KEY_PASSWORD = 'liberlive';  // 固定口令（源码公开，仅作密文派生盐，不提供保密性）
const KEY_PREFIX = 'MGK2.';  // 密文内含发放时间戳；MGK1. 无此字段，已不支持
const AUTH_TTL_MS = 72 * 60 * 60 * 1000;  // 授权有效期 72 小时，从密文生成时刻起算
let bleKey = null;        // 运行时解密出的 12 字节 key；未解锁/已过期时为 null
let keyUnlockedAt = 0;    // 密文内嵌的发放时间戳，用于 72h 到期检查（每次解锁都从密文解出，不被点击重置）
const BLE_SERVICE_UUID = 0x00FF;
const BLE_NOTIFY_UUID = 0xA101;  // 设备→主机 通知（notify-only，唯一订阅对象）
const BLE_NAME_PREFIX = 'LiberLive';
const TLVC_HEAD0 = 0x24;
const TLVC_HEAD1 = 0x4D;         // 'M' APP→设备
const TLVC_HEAD1_REPLY = 0x41;   // 'A' 设备→APP

/* ---------- 密钥：密文输入 / 派生 / 记忆 ---------- */
function b64uEncode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uDecode(s) {
  let t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  const bin = atob(t);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function hexToKey(hex) {
  const s = String(hex).replace(/[^0-9a-fA-F]/g, '');
  if (s.length !== 24) throw new Error('明文 key 需为 24 位 hex（12 字节）');
  const out = new Uint8Array(12);
  for (let i = 0; i < 12; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}
async function deriveAesKey(pwd, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pwd), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}
// 密文 = salt(16) + iv(12) + AES-GCM( key(12) + issuedAt(8, ms 大端) )
// issuedAt 在加密区内，对方拿到密文+口令也无法篡改；每次解锁都解出同一时间戳，无法靠点按钮续期
async function encryptKey(plainKey) {
  const pwd = KEY_PASSWORD;  // 固定口令，无需用户输入
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await deriveAesKey(pwd, salt);
  const issued = Date.now();
  const payload = new Uint8Array(20);
  payload.set(plainKey, 0);
  const big = BigInt(issued);
  for (let i = 0; i < 8; i++) payload[12 + i] = Number((big >> BigInt(8 * (7 - i))) & 0xFFn);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, payload));
  const blob = new Uint8Array(16 + 12 + ct.length);
  blob.set(salt, 0); blob.set(iv, 16); blob.set(ct, 28);
  return KEY_PREFIX + b64uEncode(blob);
}
async function decryptKey(enc) {
  const pwd = KEY_PASSWORD;  // 固定口令，无需用户输入
  if (typeof enc !== 'string') throw new Error('密文格式不对');
  if (enc.indexOf('MGK1.') === 0) throw new Error('旧版密文无期限字段，请重新联系管理员获取 MGK2. 密文');
  if (enc.indexOf(KEY_PREFIX) !== 0) throw new Error('密文需以 MGK2. 开头');
  const blob = b64uDecode(enc.slice(KEY_PREFIX.length));
  if (blob.length < 40) throw new Error('密文长度不足');
  const salt = blob.slice(0, 16);
  const iv = blob.slice(16, 28);
  const ct = blob.slice(28);
  const aes = await deriveAesKey(pwd, salt);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aes, ct));
  if (plain.length !== 20) throw new Error('密文格式不对（应为 key+时间戳）');
  let big = 0n;
  for (let i = 0; i < 8; i++) big = (big << 8n) | BigInt(plain[12 + i]);
  return { key: plain.slice(0, 12), issuedAt: Number(big) };
}

/* ---------- CRC（与 firmware 一致） ---------- */
const CRC16_TAB = [
  0x0000,0x1021,0x2042,0x3063,0x4084,0x50a5,0x60c6,0x70e7,0x8108,0x9129,0xa14a,0xb16b,0xc18c,0xd1ad,0xe1ce,0xf1ef,
  0x1231,0x0210,0x3273,0x2252,0x52b5,0x4294,0x72f7,0x62d6,0x9339,0x8318,0xb37b,0xa35a,0xd3bd,0xc39c,0xf3ff,0xe3de,
  0x2462,0x3443,0x0420,0x1401,0x64e6,0x74c7,0x44a4,0x5485,0xa56a,0xb54b,0x8528,0x9509,0xe5ee,0xf5cf,0xc5ac,0xd58d,
  0x3653,0x2672,0x1611,0x0630,0x76d7,0x66f6,0x5695,0x46b4,0xb75b,0xa77a,0x9719,0x8738,0xf7df,0xe7fe,0xd79d,0xc7bc,
  0x48c4,0x58e5,0x6886,0x78a7,0x0840,0x1861,0x2802,0x3823,0xc9cc,0xd9ed,0xe98e,0xf9af,0x8948,0x9969,0xa90a,0xb92b,
  0x5af5,0x4ad4,0x7ab7,0x6a96,0x1a71,0x0a50,0x3a33,0x2a12,0xdbfd,0xcbdc,0xfbbf,0xeb9e,0x9b79,0x8b58,0xbb3b,0xab1a,
  0x6ca6,0x7c87,0x4ce4,0x5cc5,0x2c22,0x3c03,0x0c60,0x1c41,0xedae,0xfd8f,0xcdec,0xddcd,0xad2a,0xbd0b,0x8d68,0x9d49,
  0x7e97,0x6eb6,0x5ed5,0x4ef4,0x3e13,0x2e32,0x1e51,0x0e70,0xff9f,0xefbe,0xdfdd,0xcffc,0xbf1b,0xaf3a,0x9f59,0x8f78,
  0x9188,0x81a9,0xb1ca,0xa1eb,0xd10c,0xc12d,0xf14e,0xe16f,0x1080,0x00a1,0x30c2,0x20e3,0x5004,0x4025,0x7046,0x6067,
  0x83b9,0x9398,0xa3fb,0xb3da,0xc33d,0xd31c,0xe37f,0xf35e,0x02b1,0x1290,0x22f3,0x32d2,0x4235,0x5214,0x6277,0x7256,
  0xb5ea,0xa5cb,0x95a8,0x8589,0xf56e,0xe54f,0xd52c,0xc50d,0x34e2,0x24c3,0x14a0,0x0481,0x7466,0x6447,0x5424,0x4405,
  0xa7db,0xb7fa,0x8799,0x97b8,0xe75f,0xf77e,0xc71d,0xd73c,0x26d3,0x36f2,0x0691,0x16b0,0x6657,0x7676,0x4615,0x5634,
  0xd94c,0xc96d,0xf90e,0xe92f,0x99c8,0x89e9,0xb98a,0xa9ab,0x5844,0x4865,0x7806,0x6827,0x18c0,0x08e1,0x3882,0x28a3,
  0xcb7d,0xdb5c,0xeb3f,0xfb1e,0x8bf9,0x9bd8,0xabbb,0xbb9a,0x4a75,0x5a54,0x6a37,0x7a16,0x0af1,0x1ad0,0x2ab3,0x3a92,
  0xfd2e,0xed0f,0xdd6c,0xcd4d,0xbdaa,0xad8b,0x9de8,0x8dc9,0x7c26,0x6c07,0x5c64,0x4c45,0x3ca2,0x2c83,0x1ce0,0x0cc1,
  0xef1f,0xff3e,0xcf5d,0xdf7c,0xaf9b,0xbfba,0x8fd9,0x9ff8,0x6e17,0x7e36,0x4e55,0x5e74,0x2e93,0x3eb2,0x0ed1,0x1ef0
];

function crc16(buf, off, len) {
  let crc = 0;
  for (let i = 0; i < len; i++) {
    crc = (crc << 8) ^ CRC16_TAB[((crc >> 8) ^ buf[off + i]) & 0x00FF];
  }
  return crc & 0xFFFF;
}

// CRC8 poly 0x31, MSB-first, init 0（与 firmware crc8tab_msb 等价）
function crc8(buf, off, len) {
  let crc = 0;
  for (let i = 0; i < len; i++) {
    crc ^= buf[off + i];
    for (let b = 0; b < 8; b++) {
      if (crc & 0x80) crc = ((crc << 1) ^ 0x31) & 0xFF;
      else crc = (crc << 1) & 0xFF;
    }
  }
  return crc & 0xFF;
}

/* ---------- TLVC 编解码 ---------- */
// 12 字节 IV：8 随机 + 4 时间戳（与 firmware encrypt_generate_iv 一致）
function generateIv() {
  const iv = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(iv.subarray(0, 8));
  } else {
    for (let i = 0; i < 8; i++) iv[i] = (Math.random() * 256) | 0;
  }
  const t = (Date.now() & 0xFFFFFFFF) >>> 0;
  iv[8] = t & 0xFF; iv[9] = (t >>> 8) & 0xFF; iv[10] = (t >>> 16) & 0xFF; iv[11] = (t >>> 24) & 0xFF;
  return iv;
}

function utf8(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let c = str.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) { out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F)); }
    else { out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F)); }
  }
  return out;
}

// 组一帧 TLVC（tag 字符串/字节 + value 字节）。head1 默认 'M'（发送）；'A' 仅用于测试构造回包帧。
function tlvcPack(tag, valueBytes, key, head1) {
  if (head1 === undefined) head1 = TLVC_HEAD1;
  const iv = generateIv();
  const ivLen = iv.length;
  const tagB = (typeof tag === 'string') ? utf8(tag) : Array.from(tag);
  const tagLen = tagB.length;
  const valLen = valueBytes.length;
  const packLen = 5 + ivLen + 1 + tagLen + valLen + 2;
  const packLenField = packLen | (ivLen << 12);

  const buf = [];
  buf.push(TLVC_HEAD0, head1);
  buf.push(packLenField & 0xFF, (packLenField >> 8) & 0xFF);
  for (let i = 0; i < ivLen; i++) buf.push(iv[i]);

  const crc8Len = 4 + ivLen;
  buf.push(crc8(buf, 0, crc8Len));

  const encStart = crc8Len + 1;
  buf.push(tagLen);
  for (let i = 0; i < tagLen; i++) buf.push(tagB[i]);
  for (let i = 0; i < valLen; i++) buf.push(valueBytes[i]);

  for (let i = 0; i < buf.length - encStart; i++) {
    const idx = encStart + i;
    buf[idx] ^= key[i % key.length];
    buf[idx] ^= iv[i % ivLen];
  }
  const crc = crc16(buf, encStart, buf.length - encStart);
  buf.push(crc & 0xFF, (crc >> 8) & 0xFF);
  return new Uint8Array(buf);
}

// 解析累积缓冲区中的完整帧：返回 { frames:[{tag,tagBytes,text}], rest }（rest 为未收全的字节）
function tlvcParse(buffer, key) {
  const frames = [];
  let i = 0;
  const n = buffer.length;
  while (i + 4 <= n) {
    if (buffer[i] !== TLVC_HEAD0 ||
      (buffer[i + 1] !== TLVC_HEAD1 && buffer[i + 1] !== TLVC_HEAD1_REPLY)) { i++; continue; }
    const lenL = buffer[i + 2];
    const lenH = buffer[i + 3];
    const ivLen = (lenH >> 4) & 0x0F;
    const totalLen = ((lenH & 0x0F) << 8) | lenL;
    if (i + totalLen > n) break; // 帧未收全
    const crc8Len = 4 + ivLen;
    const crc8Calc = crc8(buffer, i, crc8Len);
    if (crc8Calc !== buffer[i + crc8Len]) { i++; continue; }
    const encStart = i + 5 + ivLen;
    const encEnd = i + totalLen - 2;
    const crcCalc = crc16(buffer, encStart, encEnd - encStart);
    const crcRecv = buffer[i + totalLen - 2] | (buffer[i + totalLen - 1] << 8);
    if (crcCalc !== crcRecv) { i++; continue; }
    const iv = buffer.slice(i + 4, i + 4 + ivLen);
    for (let j = 0; j < encEnd - encStart; j++) {
      const idx = encStart + j;
      buffer[idx] ^= key[j % key.length];
      buffer[idx] ^= iv[j % ivLen];
    }
    let p = encStart;
    const tagLen = buffer[p++];
    const tagBytes = [];
    for (let k = 0; k < tagLen; k++) tagBytes.push(buffer[p++]);
    let tag = '';
    for (let k = 0; k < tagBytes.length; k++) tag += String.fromCharCode(tagBytes[k]);
    let text = '';
    for (let k = p; k < encEnd; k++) text += String.fromCharCode(buffer[k]);
    frames.push({ tag, tagBytes: new Uint8Array(tagBytes), text });
    i += totalLen;
  }
  return { frames, rest: buffer.slice(i) };
}

/* ---------- 回包 value 结构化解析（firmware callback_* 字段映射） ---------- */
const SYS_NAME_MAP = { 0: 'NONE', 1: 'MAIN', 2: 'FRET', 3: 'DSP', 4: 'SCARDINT', 5: 'SCARDEXT', 6: 'SLAVE' };
const VER_NAME_MAP = {
  0: 'NONE', 1: 'MAIN', 2: 'FRET', 3: 'DSP', 4: 'SCARDINT', 5: 'SCARDEXT', 6: 'PA',
  7: 'TABS_MAIN', 8: 'TABS_INT', 9: 'TABS_EXT', 10: 'TABS_UKULELE', 11: 'TABS_SOUNDEFF', 12: 'SLAVE'
};
const VOLUME_TYPE_MAP = {
  0: 'NONE', 1: 'MASTER', 2: 'CHORD', 3: 'DRUM', 4: 'BASS', 5: 'LEAD', 6: 'EFFECT',
  7: 'MIC_3P5MM', 8: 'MIC_UFH', 9: 'P_CHORDA', 10: 'P_CHORDB', 11: 'P_DRUMA', 12: 'P_DRUMB', 13: 'ARPEGGIO'
};
const SWITCH_TYPE_MAP = { 0: 'NONE', 1: 'RESV', 2: 'BT', 3: 'WIFI', 4: 'USE_3P5MIC', 5: 'REC_DIFFERENT' };

function textToBytes(text) {
  const b = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) b[i] = text.charCodeAt(i) & 0xFF;
  return b;
}
function readString(b, off, len) {
  let s = '';
  for (let i = 0; i < len; i++) {
    const c = b[off + i];
    s += (c >= 0x20 && c < 0x7F) ? String.fromCharCode(c) : '.';
  }
  return s;
}
// packed_str_elem_t 列表：首字节 number，随后 [type][lens][str...]
function parseStrElemList(b) {
  const n = b.length;
  if (n === 0) return [];
  const count = b[0];
  const out = [];
  let off = 1;
  for (let i = 0; i < count && off + 2 <= n; i++) {
    const type = b[off++];
    const lens = b[off++];
    if (off + lens > n) break;
    out.push({ type, str: readString(b, off, lens).trim() });
    off += lens;
  }
  return out;
}

/* ---------- 通知字节语义 ----------
 * 依据固件 v0.2/c2_guitar/components/bll_guitar/play/guitar_proto/include/ble_protocol.h：
 *   packed_notify_pick_t     9B  = state:i8 + angle0:f32(LE) + angle1:f32(LE)
 *   packed_notify_keyboard_t 44B = knob + keyboard[12][3] + bpm + string[6]
 *   packed_notify_basic_t   14B  = key,bpm,vol,bat,mode,keys[6] + state_keys,state_slot,state_usb
 * 重要：固件 bg_mirror_picks() 只写 angle0/angle1，state 经 memset 后**恒为 0**——
 *   noti_picks 是拨片角度采样，不是拨弦事件；拨弦事件由 noti_chord(pickid) 与
 *   noti_event(type=4 双拨) 承载。故「拨片 A/B 上下拨」需按角度变化判断。
 */
const NOTI_KEY_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/* ---------- 指板按键语义（与固件 fboard_remote_events.c:50-63 对齐） ----------
 * C2 / U1 模拟量：按下=0，释放=255（板侧已按阈值归一）；
 * C2 Neo 开关量：按下=1，释放=0。
 * 因此"释放基线"必须实测推断，不能写死 FF=未按。
 * noti_frets 是 36 键电平快照而非按键事件，需 Web 端自行做边沿检测。
 */
const FRET_STORE = 'mgble.fret.v1';
const FRET_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'w', 'a', 's', 'd', 'p', 'Enter', '1', '2', '3', '4'];
const FRET_PRESETS = {
  snake:      {'1-1':'ArrowUp', '2-1':'ArrowDown', '3-1':'ArrowLeft', '4-1':'ArrowRight'},
  tetris:     {'1-1':'ArrowLeft', '2-1':'ArrowRight', '3-1':'ArrowUp', '4-1':'ArrowDown', '5-1':' '},
  breakout:   {'1-1':'ArrowLeft', '1-2':'ArrowRight', '2-1':'ArrowUp'},
  mole:       {'1-1':'1', '1-2':'2', '1-3':'3', '2-1':'4', '2-2':'5', '2-3':'6', '3-1':'7', '3-2':'8', '3-3':'9'},
  plane:      {'1-1':'ArrowUp', '2-1':'ArrowDown', '3-1':'ArrowLeft', '4-1':'ArrowRight'},
  flappy:     {'1-1':' '},
  dino:       {'1-1':'ArrowUp'},
  pianotiles: {'1-1':'d', '2-1':'f', '3-1':'j', '4-1':'k'},
  jumpjump:   {'1-1':' '},
  down100:    {'1-1':'ArrowLeft', '2-1':'ArrowRight'},
  racing:     {'1-1':'ArrowLeft', '2-1':'ArrowRight'},
  simon:      {'1-1':'1', '1-2':'2', '2-1':'3', '2-2':'4'},
};
let fretCfg = { on: true, polarity: 'auto', thr: 1, keys: {}, done: {} };
const fretLearn = { counts: null, frames: 0, baseline: null };
const fretPrev = new Uint8Array(36);
const fretLast = new Float64Array(36);

// iframe 内嵌时顶层路径恒为 '/'，改由宿主在切游戏时设置 activeGame 覆盖；
// 直接单独打开游戏页时仍从 location.pathname 识别，行为不变。
let activeGame = '';
function setActiveGame(g) {
  activeGame = g || '';
  if (activeGame) { ensurePickPreset(); ensureFretPreset(); }
  resetPickState();
  resetFretState();
  // 让侧栏下拉/状态立即反映新游戏的映射
  try { if (typeof renderMapList === 'function') renderMapList(); } catch (e) {}
  const sel = typeof document !== 'undefined' && document.getElementById('pickPreset');
  if (sel) sel.value = activeGame;
}
function fretGameKey() {
  if (activeGame) return activeGame;
  const m = /\/games\/([^/]+)\//.exec(location.pathname || '');
  return m ? m[1] : '';
}
function fretRules() {
  const g = fretGameKey();
  return fretCfg.keys[g] || {};
}
// 首次进入某游戏自动载入推荐指板映射；用户清空/改过后不再覆盖
function ensureFretPreset() {
  const g = fretGameKey();
  if (!g || !FRET_PRESETS[g]) return;
  if (!fretCfg.keys) fretCfg.keys = {};
  if (!fretCfg.done) fretCfg.done = {};
  if (fretCfg.done[g]) return;
  // 老配置已有映射时视作用户自定义，保留但不重复套用预设
  if (fretCfg.keys[g] && Object.keys(fretCfg.keys[g]).length) {
    fretCfg.done[g] = true;
    saveFretCfg();
    return;
  }
  fretCfg.keys[g] = Object.assign({}, FRET_PRESETS[g]);
  fretCfg.done[g] = true;
  saveFretCfg();
}
// 迁移：打砖块指板发射键由空格改为 ↑
function migrateBreakoutFret() {
  const rules = fretCfg.keys && fretCfg.keys.breakout;
  if (rules && rules['2-1'] === ' ') {
    rules['2-1'] = 'ArrowUp';
    saveFretCfg();
  }
}
function loadFretCfg() {
  try {
    const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(FRET_STORE) : null;
    const o = raw ? JSON.parse(raw) : null;
    if (!o || typeof o !== 'object') return;
    fretCfg.on = o.on !== false;
    fretCfg.polarity = (o.polarity === 'low' || o.polarity === 'high') ? o.polarity : 'auto';
    fretCfg.thr = Number.isFinite(+o.thr) ? Math.max(1, Math.min(255, +o.thr)) : 1;
    if (o.keys && typeof o.keys === 'object') fretCfg.keys = o.keys;
    if (o.done && typeof o.done === 'object') fretCfg.done = o.done;
  } catch (e) { /* 隐私模式忽略 */ }
}
function saveFretCfg() {
  try { localStorage.setItem(FRET_STORE, JSON.stringify(fretCfg)); } catch (e) {}
}
// 释放基线：auto 模式累计前 10 帧的众数；低电平型基线≈255，高电平型基线≈0
function fretBaseline(bytes) {
  if (fretCfg.polarity === 'low') return 255;
  if (fretCfg.polarity === 'high') return 0;
  if (fretLearn.baseline !== null) return fretLearn.baseline;
  if (!fretLearn.counts) fretLearn.counts = new Map();
  for (let r = 0; r < 12; r++) for (let c = 0; c < 3; c++) {
    const v = bytes[1 + r * 3 + c];
    if (v === undefined) continue;
    fretLearn.counts.set(v, (fretLearn.counts.get(v) || 0) + 1);
  }
  if (++fretLearn.frames >= 10) {
    let best = 0, n = -1;
    fretLearn.counts.forEach((cnt, v) => { if (cnt > n) { n = cnt; best = v; } });
    fretLearn.baseline = best;
  }
  return fretLearn.baseline;
}
function fretPressed(v, baseline) {
  if (v === undefined || baseline === null) return false;
  // 低电平按下：基线 - 当前值 ≥ 阈值；高电平按下：当前值 - 基线 ≥ 阈值
  return baseline > 127 ? (baseline - v >= fretCfg.thr) : (v - baseline >= fretCfg.thr);
}

function describeNotify(tag, bytes) {
  if (!bytes || !bytes.length) return null;
  let labels = null;
  const rows = [];

  if (tag === 'noti_picks') {
    labels = ['状态(恒0)'];
    for (let g = 0; g < 2; g++) {
      for (let k = 0; k < 4; k++) labels.push((g ? 'B' : 'A') + '角b' + k);
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const a0 = bytes.length >= 5 ? dv.getFloat32(1, true) : null;
    const a1 = bytes.length >= 9 ? dv.getFloat32(5, true) : null;
    rows.push(['拨片A角', a0 === null ? '—' : a0.toFixed(1) + '°']);
    rows.push(['拨片B角', a1 === null ? '—' : a1.toFixed(1) + '°']);
    rows.push(['说明', '角度采样·非拨弦事件；拨弦看 noti_chord / noti_event']);
  } else if (tag === 'noti_frets') {
    labels = ['旋钮'];
    for (let r = 0; r < 12; r++) for (let c = 0; c < 3; c++) labels.push('键' + (r + 1) + '-' + (c + 1));
    labels.push('BPM');
    for (let s = 0; s < 6; s++) labels.push('弦' + (s + 1));
    const keys = [];
    const baseline = fretLearn.baseline !== null ? fretLearn.baseline
      : (fretCfg.polarity === 'high' ? 0 : fretCfg.polarity === 'low' ? 255 : null);
    for (let r = 0; r < 12; r++) for (let c = 0; c < 3; c++) {
      const v = bytes[1 + r * 3 + c];
      const pressed = baseline === null
        ? (v !== undefined && v !== 0xff && v !== 0) // 自动学习未完成时的兼容回退
        : fretPressed(v, baseline);
      if (pressed) keys.push((r + 1) + '-' + (c + 1) + ':' + v.toString(16).padStart(2, '0'));
    }
    const strs = [];
    for (let s = 0; s < 6; s++) {
      const v = bytes[38 + s];
      if (v !== undefined && v !== 0xff && v !== 0) strs.push((s + 1) + ':' + v.toString(16).padStart(2, '0'));
    }
    rows.push(['旋钮/BPM', String(bytes[0]) + ' / ' + String(bytes[37])]);
    rows.push(['按键(基线' + (baseline === null ? '学习中' : baseline) + ')', keys.length ? keys.slice(0, 4).join(' ') : '全未按']);
    rows.push(['琴弦(FF=未按)', strs.length ? strs.join(' ') : '全未按']);
  } else if (tag === 'noti_chord') {
    // 只标注已确认字段，其余留空，避免把未公开字节误读成 pickid
    labels = ['弦/行', '保留', '根音'];
    for (let i = 3; i < 64; i++) labels.push('');
    rows.push(['真拨弦', 'row=' + String(bytes[0]) + ' · root=' + String(bytes[2])]);
    rows.push(['说明', '已派发 ble-strum；[1] 及 [3:] 未公开，原样保留']);
  } else if (tag === 'noti_basic') {
    labels = ['调性', 'BPM', '音量', '电量', '模式'];
    for (let k = 0; k < 6; k++) labels.push('保留');
    labels.push('端口位', '槽位', 'USB');
    const key = bytes[0];
    const portBits = [];
    if (bytes[11] & 1) portBits.push('电源键');
    if (bytes[11] & 2) portBits.push('3.5mm');
    if (bytes[11] & 4) portBits.push('6.35mm');
    const keyName = (key !== undefined && key < 12) ? NOTI_KEY_NAMES[key] : String(key);
    rows.push(['调性/BPM', keyName + ' / ' + String(bytes[1])]);
    rows.push(['音量/电量/模式', String(bytes[2]) + ' / ' + String(bytes[3]) + ' / ' + String(bytes[4])]);
    rows.push(['端口', portBits.length ? portBits.join('+') : '无']);
  } else {
    return null;
  }

  const cells = Array.from(bytes.slice(0, 64), (v, i) => [
    i + ':' + v.toString(16).padStart(2, '0'),
    labels[i] || '',
  ]);
  return { cells, rows, ellipsis: bytes.length > 64 };
}

function parseBleReplyValue(tag, text) {
  const b = textToBytes(text);
  if (b.length === 0) return null;
  try {
    switch (tag) {
      case 'get_func_support': {
        if (b.length < 1) return null;
        return `is_support=${b[0]}`;
      }
      case 'get_uids_all': {
        const elems = parseStrElemList(b);
        if (elems.length === 0) return null;
        return elems.map(e => `${SYS_NAME_MAP[e.type] || e.type}=${e.str}`).join(', ');
      }
      case 'get_vers_all': {
        const elems = parseStrElemList(b);
        if (elems.length === 0) return null;
        return elems.map(e => `${VER_NAME_MAP[e.type] || e.type}=${e.str}`).join(', ');
      }
      case 'get_volume': {
        if (b.length < 1) return null;
        const count = b[0];
        const parts = [];
        for (let i = 0; i < count && 1 + i * 2 + 2 <= b.length; i++) {
          const type = b[1 + i * 2];
          const vol = b[1 + i * 2 + 1];
          parts.push(`${VOLUME_TYPE_MAP[type] || type}=${vol}`);
        }
        return parts.join(', ');
      }
      case 'get_sys_onoff': {
        if (b.length < 2) return null;
        return `type=${SWITCH_TYPE_MAP[b[0]] || b[0]}, value=${b[1]}`;
      }
      case 'get_sys_encrypted': {
        if (b.length < 1) return null;
        const count = b[0];
        const parts = [];
        for (let i = 0; i < count && 1 + i * 2 + 2 <= b.length; i++) {
          const type = b[1 + i * 2];
          const val = b[1 + i * 2 + 1];
          parts.push(`${SYS_NAME_MAP[type] || type}=${val}`);
        }
        return parts.join(', ');
      }
      case 'get_mic_info': {
        if (b.length < 2) return null;
        const battery = b[0], verlen = b[1];
        if (2 + verlen > b.length) return null;
        return `battery=${battery}%, version=${readString(b, 2, verlen)}`;
      }
      case 'get_mic_reverb': {
        if (b.length < 2) return null;
        return `enable=${b[0]}, perc=${b[1]}%`;
      }
      case 'noti_chord': {
        // 和弦拨弦通知：value = [row, ?, root, ...]（与 SheetTool device-link 同构）
        if (b.length < 3) return null;
        return `row=${b[0]}, root=${b[2]}`;
      }
      default:
        return null;
    }
  } catch (e) {
    return null;
  }
}

// 顶层逗号拆字段（忽略方括号内的逗号）
function splitTopLevelFields(s) {
  const out = [];
  let depth = 0, cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '[') depth++;
    else if (c === ']') depth = Math.max(0, depth - 1);
    if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim());
  return out.filter(f => f.length > 0);
}

/* ---------- 通用小工具 ---------- */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function isPrintableAscii(text) {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0x20 && c < 0x7F) continue;
    if (c === 0x09 || c === 0x0A || c === 0x0D) continue;
    return false;
  }
  return true;
}
// Uint8Array / DataView → hex 字符串
function bytesToHex(input, max) {
  const b = (input instanceof Uint8Array) ? input : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const n = (max === undefined) ? b.length : Math.min(b.length, max);
  const arr = [];
  for (let i = 0; i < n; i++) arr.push(b[i].toString(16).padStart(2, '0').toUpperCase());
  let s = arr.join(' ');
  if (b.length > n) s += ` … (${b.length}B)`;
  return s;
}
function nowStr() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}
// 顶层 → iframe：把 BLE 事件与连接状态同步给内嵌游戏页（游戏监听的是自己的 window）
function relayToFrame(kind, payload) {
  if (IN_FRAME || typeof document === 'undefined') return;
  const frame = document.getElementById('mgble-game-frame');
  const w = frame && frame.contentWindow;
  if (!w || typeof w.postMessage !== 'function') return;
  try { w.postMessage({ __mgbleRelay: 1, kind, payload }, '*'); } catch (e) { /* 忽略 */ }
}
function dispatch(name, detail) {
  if (IN_FRAME) return; // 从属模式不自行产生事件，只重放宿主转发的
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent(name, { detail }));
  }
  relayToFrame('event', { name, detail });
}

/* =====================================================================
 * 左侧常驻菜单栏 UI（自动注入，所有页面生效）
 * ===================================================================== */
const MGBLE_CSS = `
#mgble-bar{position:fixed;left:0;top:0;height:100vh;width:380px;z-index:200;display:flex;flex-direction:column;
  background:#141f33;border-right:1px solid #334155;box-shadow:6px 0 24px rgba(2,6,23,.45);
  transition:width .22s ease, transform .22s ease;font-family:inherit;font-size:16px;}
#mgble-bar .mgble-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid #263449;flex:0 0 auto;}
#mgble-bar .mgble-title{font-weight:800;font-size:1.15rem;color:#e2e8f0;white-space:nowrap;}
#mgble-bar .mgble-title b{color:#38bdf8;}
#mgble-dot{width:10px;height:10px;border-radius:50%;background:#64748b;margin-left:auto;flex:0 0 auto;}
#mgble-dot.on{background:#34d399;box-shadow:0 0 8px rgba(52,211,153,.8);}
#mgble-toggle{margin-left:0;background:#1e293b;color:#94a3b8;border:1px solid #334155;border-radius:8px;
  width:28px;height:28px;cursor:pointer;font-size:.85rem;line-height:1;flex:0 0 auto;}
#mgble-toggle:hover{color:#38bdf8;border-color:#38bdf8;}
#mgble-bar .mgble-body{flex:1 1 auto;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:12px;}
#mgble-bar.collapsed{width:52px;}
#mgble-bar.collapsed .mgble-title,#mgble-bar.collapsed .mgble-body,#mgble-bar.collapsed #mgble-dot{display:none;}
#mgble-bar.collapsed .mgble-head{flex-direction:column;padding:10px 6px;}
.mgble-card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:12px;}
.mgble-card-title{font-weight:700;font-size:1.02rem;color:#e2e8f0;margin-bottom:9px;display:flex;align-items:center;gap:6px;}
.mgble-card-title .mgble-count{margin-left:auto;color:#94a3b8;font-size:.86rem;font-weight:400;}
#mgble-bar .ble-status{padding:7px 11px;border-radius:8px;background:#0f172a;border:1px solid #334155;font-size:.9rem;margin-bottom:9px;color:#94a3b8;word-break:break-all;}
#mgble-bar .ble-status.ok{color:#34d399;border-color:rgba(52,211,153,.4);}
#mgble-bar .ble-status.err{color:#f87171;border-color:rgba(248,113,113,.4);}
#mgble-bar .row-line{display:flex;align-items:center;gap:6px;margin-bottom:9px;font-size:.92rem;color:#94a3b8;}
#mgble-bar .device-name{color:#38bdf8;font-weight:600;font-family:ui-monospace,Consolas,monospace;word-break:break-all;}
#mgble-bar .btn-row{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px;}
.mgbtn{background:linear-gradient(135deg,#38bdf8,#0ea5e9);color:#04263a;border:none;border-radius:999px;
  padding:7px 16px;font-size:.92rem;font-weight:700;cursor:pointer;font-family:inherit;}
.mgbtn:hover{filter:brightness(1.08);}
.mgbtn.ghost{background:#1e293b;color:#e2e8f0;border:1px solid #334155;}
.mgbtn.danger{background:linear-gradient(135deg,#f87171,#ef4444);color:#fff;}
.mgbtn.tiny{padding:4px 12px;font-size:.86rem;}
.mgselect{background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:8px;padding:6px 10px;font-family:inherit;font-size:.92rem;}
#mgble-bar .ble-hint{color:#94a3b8;font-size:.84rem;line-height:1.7;}
#mgble-bar .ble-key-box{background:#0f172a;border:1px dashed #334155;border-radius:8px;padding:8px;margin-bottom:8px;}
#mgble-bar .ble-key-title{font-size:.82rem;color:#94a3b8;margin-bottom:6px;}
#mgble-bar .mginput-key{width:100%;box-sizing:border-box;background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:6px 8px;font-family:ui-monospace,Consolas,monospace;font-size:.78rem;margin-bottom:5px;}
#mgble-bar .key-remember{display:flex;align-items:center;gap:3px;font-size:.8rem;color:#94a3b8;white-space:nowrap;}
#mgble-bar .key-gen{margin-top:6px;}
#mgble-bar .key-gen summary{cursor:pointer;color:#7dd3fc;font-size:.8rem;}
#mgble-bar .key-out{font-family:ui-monospace,Consolas,monospace;font-size:.74rem;color:#34d399;word-break:break-all;margin-top:5px;}
#mgble-bar .ble-hint.err{color:#f87171;}
#mgble-bar code{color:#7dd3fc;font-size:.95em;}
#mgble-bar .hidden{display:none !important;}
#mgble-bar .parsed-body{display:flex;flex-direction:column;gap:8px;}
#mgble-bar .parsed-empty{color:#94a3b8;font-size:.9rem;text-align:center;padding:18px 6px;line-height:1.8;}
#mgble-bar .entry{background:#0f172a;border:1px solid #263449;border-radius:8px;padding:9px 11px;}
#mgble-bar .entry-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:4px;}
#mgble-bar .entry-tag{color:#38bdf8;font-weight:700;font-family:ui-monospace,Consolas,monospace;font-size:.9rem;word-break:break-all;}
#mgble-bar .entry-tag.noti{color:#34d399;}
#mgble-bar .entry-n{color:#64748b;font-weight:400;font-size:.82rem;margin-left:4px;}
#mgble-bar .entry-ts{color:#64748b;font-size:.8rem;white-space:nowrap;}
#mgble-bar .entry-hex{font-family:ui-monospace,Consolas,monospace;font-size:.82rem;color:#94a3b8;word-break:break-all;margin-bottom:4px;line-height:1.5;
  max-height:2.9em;overflow:hidden;}
#mgble-bar .entry-rows .erow{display:flex;justify-content:space-between;gap:8px;font-size:.88rem;padding:3px 0;border-top:1px dashed #263449;}
#mgble-bar .entry-rows .k{color:#94a3b8;white-space:nowrap;}
#mgble-bar .entry-rows .v{color:#e2e8f0;font-family:ui-monospace,Consolas,monospace;word-break:break-all;text-align:right;}
#mgble-bar .byte-row{display:flex;flex-direction:column;gap:4px;padding:4px 0;border-top:1px dashed #263449;}
#mgble-bar .byte-row .bcap{color:#94a3b8;font-size:.82rem;}
#mgble-bar .byte-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:4px 8px;font-family:ui-monospace,Consolas,monospace;font-size:.84rem;}
#mgble-bar .byte-grid .bcell{display:flex;flex-direction:column;line-height:1.3;color:#7dd3fc;white-space:nowrap;min-width:0;}
#mgble-bar .byte-grid .bcell b{font-weight:600;}
#mgble-bar .byte-grid .bcell i{color:#94a3b8;font-size:.72rem;font-style:normal;font-family:system-ui,-apple-system,sans-serif;overflow:hidden;text-overflow:ellipsis;}
#mgble-bar .entry-more{color:#64748b;font-size:.78rem;margin-top:3px;}
#mgble-bar .map-list{display:flex;flex-direction:column;gap:6px;max-height:150px;overflow-y:auto;margin-bottom:9px;}
#mgble-bar .map-empty{color:#64748b;font-size:.84rem;text-align:center;padding:12px 4px;line-height:1.7;}
#mgble-bar .map-rule{display:flex;align-items:center;gap:6px;background:#0f172a;border:1px solid #263449;border-radius:7px;padding:6px 8px;font-size:.82rem;}
#mgble-bar .map-rule.off{opacity:.5;}
#mgble-bar .map-rule .mr-desc{flex:1;color:#cbd5e1;font-family:ui-monospace,Consolas,monospace;word-break:break-all;line-height:1.4;}
#mgble-bar .map-rule .mr-key{color:#38bdf8;font-weight:700;white-space:nowrap;}
#mgble-bar .map-rule .mr-on{accent-color:#34d399;cursor:pointer;}
#mgble-bar .map-rule .mr-del{background:transparent;border:none;color:#f87171;cursor:pointer;font-size:.9rem;padding:0 2px;line-height:1;}
#mgble-bar .map-add{display:flex;align-items:center;gap:6px;margin-bottom:6px;}
#mgble-bar .map-add .mgselect{flex:1;min-width:0;}
#mgble-bar .mginput{width:58px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:8px;padding:6px 7px;font-family:inherit;font-size:.92rem;}
#mgble-bar .map-lbl{color:#94a3b8;font-size:.86rem;white-space:nowrap;}
#mgble-bar .map-last{color:#34d399;font-size:.82rem;font-family:ui-monospace,Consolas,monospace;min-height:1.2em;margin:5px 0 7px;word-break:break-all;}
/* ---- 拨片直连（A/B × 上下 → 方向键） ---- */
#mgble-bar .pick-drive{background:#0f172a;border:1px solid #263449;border-radius:9px;padding:8px 10px;margin-bottom:10px;}
#mgble-bar .pick-drive.off{opacity:.55;}
#mgble-bar .pick-head{display:flex;align-items:center;gap:6px;font-weight:700;font-size:.9rem;color:#e2e8f0;margin-bottom:7px;}
#mgble-bar .pick-head .pd-toggle{margin-left:auto;display:flex;align-items:center;gap:3px;font-weight:400;font-size:.82rem;cursor:pointer;}
#mgble-bar .pick-head .pd-on{accent-color:#34d399;cursor:pointer;}
#mgble-bar .pick-grid{display:grid;grid-template-columns:1fr 1fr;gap:5px 8px;margin-bottom:7px;}
#mgble-bar .pick-item{display:flex;align-items:center;gap:4px;font-size:.82rem;color:#cbd5e1;white-space:nowrap;}
#mgble-bar .pick-item .mgselect{width:78px;flex:none;padding:3px 5px;font-size:.82rem;}
#mgble-bar .pick-tune{display:flex;align-items:center;gap:5px;font-size:.82rem;color:#94a3b8;margin-bottom:5px;}
#mgble-bar .pick-tune .mginput{width:46px;padding:3px 5px;font-size:.82rem;}
#mgble-bar .pick-status{color:#7dd3fc;font-size:.82rem;font-family:ui-monospace,Consolas,monospace;min-height:1.2em;word-break:break-all;}
#mgble-bar .fret-rules{display:flex;flex-wrap:wrap;gap:4px;margin:6px 0;}
#mgble-bar .fret-rule{display:flex;align-items:center;gap:4px;background:#16243a;border:1px solid #2b3d55;border-radius:6px;padding:2px 5px;font-size:.8rem;color:#e2e8f0;}
#mgble-bar .fret-rule button{padding:1px 5px;font-size:.75rem;}
#mgble-bar .fret-empty{color:#64748b;font-size:.8rem;}
#mgble-bar .fret-add{display:flex;align-items:center;gap:4px;font-size:.82rem;color:#94a3b8;margin-bottom:5px;}
#mgble-bar .fret-add .mgselect{width:70px;flex:none;padding:3px 4px;font-size:.8rem;}
.mgble-fab{position:fixed;left:12px;bottom:12px;z-index:201;width:44px;height:44px;border-radius:12px;border:1px solid #334155;display:none;
  background:#1e293b;color:#38bdf8;font-size:1.25rem;cursor:pointer;box-shadow:0 6px 18px rgba(2,6,23,.5);}
.mgble-backdrop{position:fixed;inset:0;background:rgba(2,6,23,.55);z-index:199;}
@media (min-width:861px){
  body.mgble-on{padding-left:52px;}
  body.mgble-on.mgble-expanded{padding-left:380px;}
}
@media (max-width:860px){
  .mgble-fab{display:block;}
  #mgble-bar{width:min(380px,92vw);transform:translateX(-105%);}
  #mgble-bar.mobile-open{transform:translateX(0);}
  #mgble-bar.collapsed{width:min(380px,92vw);}
  #mgble-bar.collapsed .mgble-title,#mgble-bar.collapsed .mgble-body,#mgble-bar.collapsed #mgble-dot{display:revert;}
  #mgble-bar.collapsed .mgble-head{flex-direction:row;padding:12px 14px;}
}
`;

const MGBLE_HTML = `
  <div class="mgble-head">
    <button id="mgble-toggle" title="收起 / 展开">&raquo;</button>
    <span class="mgble-title">🔧 <b>BLE</b> 调试台</span>
    <span id="mgble-dot" title="连接状态"></span>
  </div>
  <div class="mgble-body">
    <section class="mgble-card">
      <div class="mgble-card-title">① BLE 连接</div>
      <div id="bleStatus" class="ble-status">点击扫描连接</div>
      <div class="ble-key-box">
        <div class="ble-key-title">🔑 密钥（运行时输入，源码不含）</div>
        <input id="bleKeyEnc" class="mginput-key" type="text" placeholder="粘贴 MGK2. 开头的密文" spellcheck="false">
        <div class="btn-row">
          <button id="btnKeyUnlock" class="mgbtn tiny">解锁</button>
          <label class="key-remember"><input id="keyRemember" type="checkbox"> 记住此设备</label>
          <button id="btnKeyClear" class="mgbtn ghost tiny">清除</button>
        </div>
        <div id="keyStatus" class="ble-hint">未设置密钥，通知无法解密</div>
        <details class="key-gen">
          <summary>如何生成密文？（明文只在本机处理）</summary>
          <input id="keyGenPlain" class="mginput-key" type="text" placeholder="明文 key：24 位 hex" spellcheck="false">
          <button id="btnKeyGen" class="mgbtn tiny">生成密文（口令固定 liberlive）</button>
          <div id="keyGenOut" class="key-out"></div>
        </details>
      </div>
      <div class="row-line"><span>设备</span><span id="bleDeviceName" class="device-name">—</span></div>
      <div class="btn-row">
        <button id="btnBleConnect" class="mgbtn">扫描连接</button>
        <button id="btnBleDisconnect" class="mgbtn danger hidden">断开</button>
      </div>
      <p class="ble-hint">LiberLive C/U 系列 · 服务 0x00FF · 仅订阅 0xA101 通知</p>
    </section>

    <section class="mgble-card">
      <div class="mgble-card-title">② 拨片直连 · 按键映射 <span id="mapCount" class="mgble-count"></span></div>
      <div id="pickDrive" class="pick-drive">
        <div class="pick-head">🎸 拨片直连 <label class="pd-toggle"><input id="pickOn" class="pd-on" type="checkbox" checked> 启用</label></div>
        <div class="pick-grid">
          <div class="pick-item"><span>A↑</span><select id="pickAu" class="mgselect"></select></div>
          <div class="pick-item"><span>A↓</span><select id="pickAd" class="mgselect"></select></div>
          <div class="pick-item"><span>B↑</span><select id="pickBu" class="mgselect"></select></div>
          <div class="pick-item"><span>B↓</span><select id="pickBd" class="mgselect"></select></div>
        </div>
        <div class="pick-tune"><span>角度阈</span><input id="pickAng" class="mginput" type="number" min="2" max="90" value="8"><span>°</span><span>速度阈</span><input id="pickVel" class="mginput" type="number" min="10" max="500" value="50"><span>°/s</span></div>
        <div class="pick-tune"><label><input id="pickRevA" type="checkbox"> A 反向</label><label><input id="pickRevB" type="checkbox"> B 反向</label></div>
        <div id="pickStatus" class="pick-status">等待 noti_picks…</div>
      </div>
      <div id="fretDrive" class="pick-drive">
        <div class="pick-head">🎹 指板直连 <label class="pd-toggle"><input id="fretOn" class="pd-on" type="checkbox" checked> 启用</label></div>
        <div class="pick-tune"><span>极性</span><select id="fretPolarity" class="mgselect"><option value="auto">自动识别</option><option value="low">低电平按下</option><option value="high">高电平按下</option></select><span>阈值</span><input id="fretThr" class="mginput" type="number" min="1" max="255" value="1"></div>
        <div class="pick-tune"><button id="fretPreset" class="mgbtn tiny">载入本游戏推荐</button><button id="fretClear" class="mgbtn ghost tiny">清空</button></div>
        <div id="fretRules" class="fret-rules"></div>
        <div class="fret-add"><select id="fretAddRow" class="mgselect"></select><select id="fretAddCol" class="mgselect"></select><select id="fretAddKey" class="mgselect"></select><button id="fretAdd" class="mgbtn tiny">添加</button></div>
        <div id="fretStatus" class="pick-status">等待 noti_frets…</div>
      </div>
      <p class="ble-hint">A/B 拨片的上下拨动 → 游戏按键，从角度变化自动判向（固件同款判据）。<b>进入游戏自动套用本游戏预设</b>（打砖块：A↑/A↓ 移动挡板，B↑/B↓ 按 ↑ 发射），下拉框可随时改；阈值调小=更灵敏，调大=更抗抖；哪个拨片上下识别反了，就单独勾选它的「A 反向 / B 反向」。<b>按住蓄力类（跳一跳）：拨片下压开始蓄力，保持按住不松，角度回零（拨片松开）才起跳</b>。</p>
      <p class="ble-hint">指板 12×3 按键上报的是<b>电平快照</b>而非按下事件，此处自动学习释放基线（C2 释放 255 / Neo 释放 0）并检测按下沿。<b>进入游戏自动套用本游戏指板预设</b>，拨片负责方向，指板负责动作键（空格 / DFJK / 数字）。</p>
      <div id="mgble-maplist" class="map-list"></div>
      <div class="map-add">
        <select id="mapTag" class="mgselect">
          <option value="noti_picks">noti_picks</option>
          <option value="noti_frets">noti_frets</option>
          <option value="noti_basic">noti_basic</option>
          <option value="noti_chord">noti_chord</option>
          <option value="*">任意 noti_*</option>
        </select>
        <span class="map-lbl">字节</span><input id="mapIdx" class="mginput" type="number" min="0" max="31" value="0">
      </div>
      <div class="map-add">
        <select id="mapOp" class="mgselect">
          <option value="eq">等于 =</option><option value="ne">不等于 ≠</option>
          <option value="gt">大于 &gt;</option><option value="lt">小于 &lt;</option>
          <option value="any">有数据即触发</option>
        </select>
        <span class="map-lbl">值</span><input id="mapVal" class="mginput" type="number" min="0" max="255" value="1">
      </div>
      <div class="map-add">
        <select id="mapKey" class="mgselect">
          <option value="ArrowUp">↑ 上</option><option value="ArrowDown">↓ 下</option>
          <option value="ArrowLeft">← 左</option><option value="ArrowRight">→ 右</option>
          <option value=" ">空格</option><option value="w">W</option><option value="a">A</option>
          <option value="s">S</option><option value="d">D</option><option value="p">P</option>
          <option value="Enter">Enter</option><option value="1">1</option><option value="2">2</option>
          <option value="3">3</option><option value="4">4</option>
        </select>
        <button id="btnMapAdd" class="mgbtn tiny">添加规则</button>
      </div>
      <div id="mapLast" class="map-last">等待通知…</div>
      <p class="ble-hint">下方为自定义字节规则（可选）：通知类型 + 字节下标 + 条件 → 按键，所有游戏页通用。<code>noti_picks</code> 的字节注释见下方解析结果。</p>
    </section>

    <section class="mgble-card">
      <div class="mgble-card-title">③ 解析结果
        <span id="parsedCount" class="mgble-count">0 条</span>
        <button id="btnClear" class="mgbtn ghost tiny">清空</button>
      </div>
      <div id="bleParsedView" class="parsed-body">
        <div class="parsed-empty">按类别固定展示，最新数据原地刷新<br>
          <code>noti_picks</code>（拨片）等主动通知以绿色 [noti] 标注</div>
      </div>
    </section>
  </div>
`;

function injectSidebar() {
  if (typeof document === 'undefined' || !document.body) return;
  if (document.getElementById('mgble-bar')) return;

  const style = document.createElement('style');
  style.textContent = MGBLE_CSS;
  document.head.appendChild(style);

  const bar = document.createElement('aside');
  bar.id = 'mgble-bar';
  bar.innerHTML = MGBLE_HTML;
  document.body.appendChild(bar);
  document.body.classList.add('mgble-on');

  // 展开/收起：桌面改宽度（52px 导轨常驻），移动端为抽屉
  const isMobile = () => window.matchMedia && window.matchMedia('(max-width: 860px)').matches;
  const toggleBtn = document.getElementById('mgble-toggle');
  toggleBtn.addEventListener('click', () => {
    if (isMobile()) {
      bar.classList.remove('mobile-open');
      removeBackdrop();
    } else {
      const collapsed = bar.classList.toggle('collapsed');
      document.body.classList.toggle('mgble-expanded', !collapsed);
      toggleBtn.innerHTML = collapsed ? '&laquo;' : '&raquo;';
    }
  });

  // 移动端浮动按钮 + 遮罩抽屉
  const fab = document.createElement('button');
  fab.id = 'mgble-fab';
  fab.className = 'mgble-fab';
  fab.innerHTML = '🔧';
  fab.title = 'BLE 调试台';
  fab.addEventListener('click', () => {
    if (bar.classList.contains('mobile-open')) {
      bar.classList.remove('mobile-open');
      removeBackdrop();
    } else {
      bar.classList.add('mobile-open');
      const bd = document.createElement('div');
      bd.className = 'mgble-backdrop';
      bd.addEventListener('click', () => { bar.classList.remove('mobile-open'); removeBackdrop(); });
      document.body.appendChild(bd);
    }
  });
  document.body.appendChild(fab);
  function removeBackdrop() {
    const bd = document.querySelector('.mgble-backdrop');
    if (bd) bd.remove();
  }

  // 默认态：桌面展开（导轨常驻），移动端收起为浮动按钮
  if (isMobile()) {
    fab.classList.remove('hidden');
  } else {
    document.body.classList.add('mgble-expanded');
  }
}

/* =====================================================================
 * 解析结果渲染：按类别固定槽位（分类显示 + 覆盖刷新，不追加、不滚动）
 *   [noti] 主动通知按 tag 独立槽位（picks/frets/basic/chord 优先固定）
 *   [native]/[enum] 回包按 tag 槽位
 *   同一类新帧只覆盖该槽位内容并累加计数，卡片位置不变。
 * ===================================================================== */
const PARSED_SLOTS = new Map(); // key -> { el, count, rank }
const SLOT_FIXED = [
  ['noti:noti_picks', '拨片 noti_picks', 'noti'],
  ['noti:noti_frets', '指板 noti_frets', 'noti'],
  ['noti:noti_basic', '基础 noti_basic', 'noti'],
  ['noti:noti_chord', '和弦 noti_chord', 'noti'],
];
const FIXED_LABEL = { 'noti:noti_picks': '拨片 noti_picks', 'noti:noti_frets': '指板 noti_frets',
  'noti:noti_basic': '基础 noti_basic', 'noti:noti_chord': '和弦 noti_chord' };

function slotRank(key) {
  const i = SLOT_FIXED.findIndex(s => s[0] === key);
  if (i >= 0) return i;
  if (key.startsWith('noti:')) return 10;
  return 20;
}

function classifySlot(title) {
  const mNoti = /^\[noti\] (\S+)/.exec(title);
  if (mNoti) {
    const key = 'noti:' + mNoti[1];
    return { key, label: FIXED_LABEL[key] || mNoti[1], kindCls: ' noti' };
  }
  const mCmd = /^\[(?:native|enum)\] (.+)$/.exec(title);
  const label = mCmd ? mCmd[1] : title;
  return { key: 'cmd:' + label, label, kindCls: '' };
}

function pushEntry(title, hexLine, rows, kind) {
  const parsedView = document.getElementById('bleParsedView');
  const parsedCountEl = document.getElementById('parsedCount');
  if (!parsedView) return;
  const empty = parsedView.querySelector('.parsed-empty');
  if (empty) empty.remove();

  const { key, label, kindCls } = classifySlot(title);
  let slot = PARSED_SLOTS.get(key);
  if (!slot) {
    const el = document.createElement('div');
    el.className = 'entry';
    // 按 rank 稳定插入（同级按出现顺序）；卡片一经创建位置固定
    const rank = slotRank(key);
    let anchor = null;
    for (const child of parsedView.children) {
      const childSlot = [...PARSED_SLOTS.values()].find(s => s.el === child);
      if (childSlot && childSlot.rank > rank) { anchor = child; break; }
    }
    parsedView.insertBefore(el, anchor);
    slot = { el, count: 0, rank };
    PARSED_SLOTS.set(key, slot);
  }
  slot.count++;

  const shownRows = (rows && rows.length) ? rows.slice(0, 4) : [];
  const rowsHtml = shownRows.length
    ? `<div class="entry-rows">${shownRows.map(r => {
        if (r[0] === '字节' && r[1] && Array.isArray(r[1].cells)) {
          // 带语义注释的格子：上排「下标:值」青色，下排中文含义灰色
          const cells = r[1].cells.map(pair =>
            `<span class="bcell"><b>${escapeHtml(pair[0])}</b><i>${escapeHtml(pair[1] || '')}</i></span>`).join('');
          return `<div class="byte-row"><span class="bcap">字节 · 下标:值 / 含义</span><div class="byte-grid">${cells}</div>`
            + (r[1].ellipsis ? '<div class="entry-more">…省略超长部分</div>' : '') + '</div>';
        }
        if (r[0] === '字节' && typeof r[1] === 'string') {
          const cells = r[1].split(/\s+/).filter(Boolean)
            .map(c => `<span class="bcell">${escapeHtml(c)}</span>`).join('');
          return `<div class="byte-row"><span class="bcap">字节</span><div class="byte-grid">${cells}</div></div>`;
        }
        return `<div class="erow"><span class="k">${escapeHtml(r[0])}</span><span class="v">${escapeHtml(r[1])}</span></div>`;
      }).join('')}</div>`
      + (rows.length > shownRows.length ? `<div class="entry-more">…另 ${rows.length - shownRows.length} 项</div>` : '')
    : '';
  const hexHtml = hexLine && hexLine !== '(无厂商/服务数据)'
    ? `<div class="entry-hex" title="${escapeHtml(hexLine)}">${escapeHtml(hexLine)}</div>`
    : (!shownRows.length ? `<div class="entry-hex">（无可显示数据）</div>` : '');

  // 覆盖刷新：只改本槽位内容，不新增节点 → 列表长度恒定，无滚动刷新
  slot.el.innerHTML = `
    <div class="entry-head">
      <span class="entry-tag${kindCls}">${escapeHtml(label)}<span class="entry-n">×${slot.count}</span></span>
      <span class="entry-ts">${nowStr()}</span>
    </div>
    ${hexHtml}
    ${rowsHtml}
  `;
  if (parsedCountEl) {
    const n = parseInt(parsedCountEl.textContent, 10) || 0;
    parsedCountEl.textContent = (n + 1) + ' 条';
  }
}

/* =====================================================================
 * 按键映射：noti_* 通知的原始字节 → 游戏键盘事件
 * 规则结构 { tag, idx, op, val, key, on }，持久化在 localStorage（所有游戏页共用）
 * ===================================================================== */
const KEYMAP_STORE = 'mgble.keymap.v1';
const OP_LABEL = { eq: '=', ne: '≠', gt: '>', lt: '<', any: '有数据' };
const OP_FN = { eq: (a, b) => a === b, ne: (a, b) => a !== b, gt: (a, b) => a > b, lt: (a, b) => a < b };
const KEY_LABEL = {
  'ArrowUp': '↑', 'ArrowDown': '↓', 'ArrowLeft': '←', 'ArrowRight': '→',
  ' ': '空格', 'w': 'W', 'a': 'A', 's': 'S', 'd': 'D', 'p': 'P',
  'Enter': 'Enter', '1': '1', '2': '2', '3': '3', '4': '4'
};
let keyRules = [];
const keyLastFire = Object.create(null);

function loadKeyMap() {
  try {
    const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(KEYMAP_STORE) : null;
    const arr = raw ? JSON.parse(raw) : [];
    keyRules = Array.isArray(arr) ? arr.filter(r => r && r.tag && r.key) : [];
  } catch (e) { keyRules = []; }
}
function saveKeyMap() {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEYMAP_STORE, JSON.stringify(keyRules));
  } catch (e) { /* 隐私模式等场景忽略 */ }
}

function ruleTagMatches(ruleTag, tag) {
  return ruleTag === '*' ? String(tag).indexOf('noti_') === 0 : ruleTag === tag;
}

// 按键派发：默认 keydown + 延迟 keyup（按游戏机制选时长）；
// HOLD = 按住不放，等外部（拨片角度回零＝物理松开）显式 releaseHeldKey 才发 keyup。
// 蓄力类玩法（跳一跳）必须用 HOLD：固定时长 keyup 会在玩家仍下压时提前起跳。
const HOLD = -1;
const heldCount = Object.create(null); // key -> 按住次数，避免多拨片方向互相误放

function emitKey(key, type) {
  try {
    const e = new KeyboardEvent(type, { key, bubbles: true, cancelable: true });
    document.dispatchEvent(e);
  } catch (err) {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'key', { value: key });
    document.dispatchEvent(e);
  }
  relayToFrame('key', { type, key }); // 游戏在 iframe 内监听自己的 document
}

// 按压时长按游戏机制选择：
//   持续状态机（下100层 keys[]）需 220ms 才能跨过采样帧；
//   字节映射规则命中跳一跳空格仍走 170ms（点按两次起跳的老语义，保留兼容）；
//   拨片直连的跳一跳空格改走 HOLD，由拨片松开驱动 keyup；
//   其余短按触发类保持 60ms。
function keyHoldMs(key) {
  const g = fretGameKey();
  if (g === 'down100') return 220;
  if (g === 'jumpjump' && key === ' ') return 170;
  if (g === 'breakout' && key === 'ArrowUp') return 90; // 发射键略长，防漏
  return 60;
}
function fireKey(key, holdMs) {
  const ms = holdMs == null ? keyHoldMs(key) : holdMs;
  emitKey(key, 'keydown');
  if (ms === HOLD) {
    heldCount[key] = (heldCount[key] || 0) + 1;
    return; // 不排定 keyup，等拨片松开
  }
  setTimeout(() => emitKey(key, 'keyup'), ms);
}
function releaseHeldKey(key) {
  if (!heldCount[key]) return;
  if (--heldCount[key] > 0) return;
  delete heldCount[key];
  emitKey(key, 'keyup');
}
function releaseAllHeldKeys() {
  Object.keys(heldCount).forEach((key) => {
    delete heldCount[key];
    emitKey(key, 'keyup');
  });
}

// 通知到达时匹配所有规则；同一规则 120ms 内不重复触发，避免高频通知刷屏
function applyKeyMapping(tag, bytes) {
  const hits = [];
  const now = Date.now();
  for (let i = 0; i < keyRules.length; i++) {
    const r = keyRules[i];
    if (r.on === false || !ruleTagMatches(r.tag, tag)) continue;
    const idx = Math.max(0, parseInt(r.idx, 10) || 0);
    const op = (r.op === 'any' || r.op in OP_FN) ? r.op : 'eq';
    const val = parseInt(r.val, 10) || 0;
    const match = op === 'any' ? bytes.length > 0 : (idx < bytes.length && OP_FN[op](bytes[idx], val));
    if (!match) continue;
    hits.push({ tag, index: i, key: r.key, byte: idx, value: bytes[idx], op });
    if (now - (keyLastFire[i] || 0) >= 120) {
      fireKey(r.key);
      keyLastFire[i] = now;
    }
  }
  if (hits.length) {
    const lastEl = document.getElementById('mapLast');
    if (lastEl) {
      const h = hits[hits.length - 1];
      lastEl.textContent = `命中 ${h.tag}[${h.byte}] ${OP_LABEL[h.op]}${h.value} → ${KEY_LABEL[h.key] || h.key}`;
    }
  }
  return hits;
}

function renderMapList() {
  const list = document.getElementById('mgble-maplist');
  const countEl = document.getElementById('mapCount');
  if (countEl) countEl.textContent = keyRules.length ? keyRules.length + ' 条' : '';
  if (!list) return;
  if (!keyRules.length) {
    list.innerHTML = '<div class="map-empty">暂无规则 · 在下方添加<br>通知字节条件 → 游戏按键</div>';
    return;
  }
  list.innerHTML = '';
  keyRules.forEach((r, i) => {
    const row = document.createElement('div');
    row.className = 'map-rule' + (r.on === false ? ' off' : '');
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.className = 'mr-on'; cb.checked = r.on !== false;
    cb.addEventListener('change', () => { keyRules[i].on = cb.checked; saveKeyMap(); renderMapList(); });
    const desc = document.createElement('span');
    desc.className = 'mr-desc';
    const cond = r.op === 'any' ? '有数据' : `${OP_LABEL[r.op] || r.op}${r.val}`;
    desc.textContent = `${r.tag}[${r.idx}] ${cond}`;
    const key = document.createElement('span');
    key.className = 'mr-key';
    key.textContent = '→ ' + (KEY_LABEL[r.key] || r.key);
    const del = document.createElement('button');
    del.className = 'mr-del'; del.title = '删除规则'; del.textContent = '×';
    del.addEventListener('click', () => { keyRules.splice(i, 1); saveKeyMap(); renderMapList(); });
    row.append(cb, desc, key, del);
    list.appendChild(row);
  });
}

/* =====================================================================
 * 拨片直连：noti_picks 角度序列 → A/B × 上下拨 → 方向键
 * 复刻 C2/Neo 固件 pick_check.c 判据（mod_config.h: ZERO_ANGLE=8°, ZERO_VEL=50°/s）。
 * 固件判定好的拨片事件不通过 BLE 上报（noti_picks 只有原始角度），故在 Web 端自行判向。
 * ===================================================================== */
const PICK_STORE = 'mgble.pick.v1';
const PICK_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'w', 'a', 's', 'd', 'p', 'Enter', '1', '2', '3', '4'];
const PICK_DEFAULT = { Au: 'ArrowUp', Ad: 'ArrowDown', Bu: 'ArrowLeft', Bd: 'ArrowRight' };
// 按游戏自动套用的拨片预设：优先保证「移动 + 动作」两类输入都可用。
// 打砖块：A 控挡板，B 任意方向都发 ↑ 发射；其余游戏按各自主要操作分配四个拨片事件。
const PICK_PRESETS = {
  snake:      Object.assign({}, PICK_DEFAULT),
  tetris:     Object.assign({}, PICK_DEFAULT),
  breakout:   { Au: 'ArrowLeft', Ad: 'ArrowRight', Bu: 'ArrowUp', Bd: 'ArrowUp' },
  mole:       { Au: 'ArrowUp', Ad: 'ArrowDown', Bu: 'ArrowLeft', Bd: ' ' },
  plane:      Object.assign({}, PICK_DEFAULT),
  flappy:     { Au: ' ', Ad: ' ', Bu: ' ', Bd: ' ' },
  dino:       { Au: 'ArrowUp', Ad: 'ArrowUp', Bu: 'ArrowUp', Bd: 'ArrowUp' },
  pianotiles: { Au: 'd', Ad: 'f', Bu: 'j', Bd: 'k' },
  jumpjump:   { Au: ' ', Ad: ' ', Bu: ' ', Bd: ' ' },
  down100:    { Au: 'ArrowLeft', Ad: 'ArrowRight', Bu: 'ArrowDown', Bd: 'ArrowDown' },
  racing:     { Au: 'ArrowLeft', Ad: 'ArrowRight', Bu: 'ArrowDown', Bd: 'ArrowDown' },
  simon:      { Au: '1', Ad: '2', Bu: '3', Bd: '4' },
};
let pickCfg = {
  on: true, ang: 8, vel: 50, revA: false, revB: false,
  keys: Object.assign({}, PICK_DEFAULT), gameKeys: {}, gamesDone: {}
};
const pickCh = [null, null];
const pickHeldKey = [null, null]; // 每个拨片通道当前按住的蓄力键（角度回零才释放）

function pickNum(v, lo, hi, def) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
}
function wrap180(d) {
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}
function f32le(bytes, off) {
  if (!bytes || off + 4 > bytes.length) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset + off, 4);
  const v = dv.getFloat32(0, true);
  return Number.isFinite(v) ? v : null;
}
function pickGameKey() { return fretGameKey(); }
// 当前页面生效的拨片映射：优先用本游戏映射，首页用通用映射
function activePickKeys() {
  const g = pickGameKey();
  return (g && pickCfg.gameKeys && pickCfg.gameKeys[g]) || pickCfg.keys;
}
// 首次进入某游戏时套用推荐映射；已保存过（含用户手动改过）则不再覆盖
function ensurePickPreset() {
  const g = pickGameKey();
  if (!g) return;
  if (!pickCfg.gameKeys) pickCfg.gameKeys = {};
  if (!pickCfg.gamesDone) pickCfg.gamesDone = {};
  if (pickCfg.gamesDone[g]) return;
  if (pickCfg.gameKeys[g]) { pickCfg.gamesDone[g] = true; savePickCfg(); return; }
  const preset = PICK_PRESETS[g];
  if (!preset) return;
  pickCfg.gameKeys[g] = Object.assign({}, preset);
  pickCfg.gamesDone[g] = true;
  savePickCfg();
}
// 迁移：打砖块发射键由空格改为 ↑，已保存的旧预设同步更新
function migrateBreakoutPick() {
  const keys = pickCfg.gameKeys && pickCfg.gameKeys.breakout;
  if (!keys) return;
  let changed = false;
  for (const k of ['Bu', 'Bd']) {
    if (keys[k] === ' ') { keys[k] = 'ArrowUp'; changed = true; }
  }
  if (changed) savePickCfg();
}
function loadPickCfg() {
  try {
    const raw = localStorage.getItem(PICK_STORE);
    const o = raw ? JSON.parse(raw) : null;
    if (!o || typeof o !== 'object') return;
    pickCfg.gameKeys = (o.gameKeys && typeof o.gameKeys === 'object') ? o.gameKeys : {};
    pickCfg.gamesDone = (o.gamesDone && typeof o.gamesDone === 'object') ? o.gamesDone : {};
    pickCfg.on = o.on !== false;
    pickCfg.ang = pickNum(o.ang, 2, 90, 8);
    pickCfg.vel = pickNum(o.vel, 10, 500, 50);
    // 兼容旧版单一 rev：迁移到 A/B 各自反向（旧配置两路一起翻）
    if (o.revA !== undefined || o.revB !== undefined) {
      pickCfg.revA = !!o.revA;
      pickCfg.revB = !!o.revB;
    } else {
      pickCfg.revA = pickCfg.revB = !!o.rev;
    }
    if (o.keys) {
      for (const k of ['Au', 'Ad', 'Bu', 'Bd']) {
        if (PICK_KEYS.indexOf(o.keys[k]) >= 0) pickCfg.keys[k] = o.keys[k];
      }
    }
  } catch (e) { /* 隐私模式忽略 */ }
}
function savePickCfg() {
  try { localStorage.setItem(PICK_STORE, JSON.stringify(pickCfg)); } catch (e) {}
}
function resetPickState() {
  // 断开/切游戏时把仍按住的蓄力键释放掉，避免跳一跳卡在蓄力态
  for (let ch = 0; ch < 2; ch++) {
    if (pickHeldKey[ch]) { releaseHeldKey(pickHeldKey[ch]); pickHeldKey[ch] = null; }
  }
  pickCh[0] = pickCh[1] = null;
  const el = document.getElementById('pickStatus');
  if (el) el.textContent = '等待 noti_picks…';
}
// 是否是「按住蓄力、松开才动作」的键：目前仅跳一跳的空格。
// 下压时发 keydown 并保持；同一拨片再次下压（未回零）不应重复 keydown。
function isHoldKey(key) { return fretGameKey() === 'jumpjump' && key === ' '; }
function firePick(ch, dir) {
  const id = ch === 0 ? (dir > 0 ? 'Ad' : 'Au') : (dir > 0 ? 'Bd' : 'Bu');
  const key = activePickKeys()[id];
  if (!key) return;
  if (isHoldKey(key)) {
    // 该拨片通道尚未按住 → 发 keydown 进入蓄力；已按住则忽略，等松开再释放
    if (!pickHeldKey[ch]) { pickHeldKey[ch] = key; fireKey(key, HOLD); }
  } else {
    fireKey(key);
  }
  const label = KEY_LABEL[key] || key;
  const lastEl = document.getElementById('mapLast');
  if (lastEl) lastEl.textContent = `拨片 ${ch ? 'B' : 'A'} ${dir > 0 ? '下拨' : '上拨'} → ${label}`;
  dispatch('ble-pick', { channel: ch ? 'B' : 'A', dir: dir > 0 ? 'down' : 'up', key, label });
}

// 每帧 noti_picks：angle0=A 拨片、angle1=B 拨片（f32 小端，单位度）
function feedPickDriver(tag, bytes) {
  if (tag !== 'noti_picks' || !pickCfg.on) return;
  const a0 = f32le(bytes, 1), a1 = f32le(bytes, 5);
  if (a0 === null) return;
  const now = Date.now();
  const angles = [a0, a1];
  const parts = [];
  for (let ch = 0; ch < 2; ch++) {
    const angle = angles[ch];
    if (angle === null || (ch === 1 && angle === 0 && a1 === 0)) {
      parts.push((ch ? 'B' : 'A') + ':—');
      continue;
    }
    let st = pickCh[ch];
    if (!st) {
      st = pickCh[ch] = { base: angle, pos: 0, vel: 0, trig: 0, hist: [{ t: now, p: 0 }], lastFire: 0, angle };
      parts.push((ch ? 'B' : 'A') + ':' + angle.toFixed(1) + '°');
      continue;
    }
    st.angle = angle;
    // pos = 相对动态基线的角度偏移（处理 359°→0° 环绕）
    const pos = wrap180(angle - st.base);
    st.pos = pos;
    st.hist.push({ t: now, p: pos });
    while (st.hist.length > 2 && now - st.hist[0].t > 120) st.hist.shift();
    const span = now - st.hist[0].t;
    // 窗口平均速度（与固件口径一致：净位移 ÷ 时长），°/s
    st.vel = span > 0 ? (pos - st.hist[0].p) * 1000 / span : 0;

    const A = pickCfg.ang, V = pickCfg.vel;
    // 回零判定：角度必须真正往回走到接近基线（|pos| < 阈值），才视为拨片松开。
    // 松开的那一刻释放该通道按住的蓄力键（如跳一跳空格），让游戏收到 keyup 起跳。
    if (Math.abs(pos) < A * 0.75) {
      st.trig = 0;                                    // 回零才允许再次触发（固件同款）
      if (pickHeldKey[ch]) { releaseHeldKey(pickHeldKey[ch]); pickHeldKey[ch] = null; }
    }
    let dir = 0;
    if (st.trig === 0) {
      if (pos > A && st.vel > V) dir = 1;             // 下拨：pos>+8° 且 vel>+50°/s
      else if (pos < -A && st.vel < -V) dir = -1;     // 上拨：pos<-8° 且 vel<-50°/s
    }
    if (dir !== 0) {
      st.trig = dir;
      if (now - st.lastFire >= 150) {
        st.lastFire = now;
        const rev = ch === 0 ? pickCfg.revA : pickCfg.revB;
        firePick(ch, rev ? -dir : dir);
      }
    }
    // 静止时缓慢跟随基线，抵消长期零点漂移；拨动中不跟随，避免阈值被"追平"
    if (Math.abs(pos) < A * 0.5) st.base = wrap180(st.base + pos * 0.02);
    parts.push((ch ? 'B' : 'A') + ':' + angle.toFixed(1) + '°' + (st.trig > 0 ? '↓' : st.trig < 0 ? '↑' : '·'));
  }
  const el = document.getElementById('pickStatus');
  if (el) el.textContent = parts.join('  ');
}

function initPickUI() {
  loadPickCfg();
  migrateBreakoutPick();
  ensurePickPreset();
  const g = pickGameKey();
  ['pickAu', 'pickAd', 'pickBu', 'pickBd'].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    const cfgKey = id.slice(4); // pickAu -> Au
    sel.innerHTML = PICK_KEYS.map(k => `<option value="${k}">${KEY_LABEL[k] || k}</option>`).join('');
    sel.value = activePickKeys()[cfgKey];
    sel.addEventListener('change', () => {
      const keys = Object.assign({}, activePickKeys());
      keys[cfgKey] = sel.value;
      // 游戏页的改动只作用于本游戏；首页改动作用于通用映射
      if (g) {
        if (!pickCfg.gameKeys) pickCfg.gameKeys = {};
        pickCfg.gameKeys[g] = keys;
        if (!pickCfg.gamesDone) pickCfg.gamesDone = {};
        pickCfg.gamesDone[g] = true;
      }
      savePickCfg();
    });
  });
  const bind = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
  bind('pickOn', 'change', (e) => {
    pickCfg.on = e.target.checked;
    savePickCfg();
    const box = document.getElementById('pickDrive');
    if (box) box.classList.toggle('off', !pickCfg.on);
    if (!pickCfg.on) resetPickState();
  });
  bind('pickAng', 'change', (e) => { pickCfg.ang = pickNum(e.target.value, 2, 90, 8); e.target.value = pickCfg.ang; savePickCfg(); });
  bind('pickVel', 'change', (e) => { pickCfg.vel = pickNum(e.target.value, 10, 500, 50); e.target.value = pickCfg.vel; savePickCfg(); });
  bind('pickRevA', 'change', (e) => { pickCfg.revA = e.target.checked; savePickCfg(); });
  bind('pickRevB', 'change', (e) => { pickCfg.revB = e.target.checked; savePickCfg(); });
  const onEl = document.getElementById('pickOn'); if (onEl) onEl.checked = pickCfg.on;
  const angEl = document.getElementById('pickAng'); if (angEl) angEl.value = pickCfg.ang;
  const velEl = document.getElementById('pickVel'); if (velEl) velEl.value = pickCfg.vel;
  const revAEl = document.getElementById('pickRevA'); if (revAEl) revAEl.checked = pickCfg.revA;
  const revBEl = document.getElementById('pickRevB'); if (revBEl) revBEl.checked = pickCfg.revB;
  const box = document.getElementById('pickDrive'); if (box) box.classList.toggle('off', !pickCfg.on);
}

/* =====================================================================
 * 指板直连：noti_frets 的 36 键电平快照 → 按下沿 → 游戏键
 * 固件上报的是电平而非事件，故在此做边沿检测；自动学习释放基线以兼容
 * C2/U1（释放 255）与 Neo（释放 0）两种机型。
 * ===================================================================== */
function resetFretState() {
  fretPrev.fill(0);
  fretLearn.counts = null;
  fretLearn.frames = 0;
  fretLearn.baseline = null;
  const el = document.getElementById('fretStatus');
  if (el) el.textContent = '等待 noti_frets…';
}
function fireFret(row, col, val) {
  const id = (row + 1) + '-' + (col + 1);
  const key = fretRules()[id];
  if (!key) return;
  const i = row * 3 + col;
  const now = Date.now();
  if (now - fretLast[i] < 150) return;
  fretLast[i] = now;
  fireKey(key);
  const label = KEY_LABEL[key] || key;
  const lastEl = document.getElementById('fretLast');
  if (lastEl) lastEl.textContent = `指板 ${id} → ${label}`;
  dispatch('ble-fret', { row: row + 1, col: col + 1, value: val, key, label });
}
/* ---------------------------------------------------------------------
 * 真拨弦 / 音乐信息事件化（只读解析，不向设备写任何命令）
 * noti_chord 已确认布局：[0]=row(弦/行)、[2]=root(根音 0..11)，其余字节未公开；
 * noti_event 的 type=4 为固件判定的双拨。两者都只派发已知字段 + 原始字节。
 * ------------------------------------------------------------------- */
const strumLast = new Map(); // 按信号独立计时，避免中间夹别的和弦时节流失效
let lastMusicInfo = { key: null, bpm: null, volume: null, battery: null }, lastMusicInfoAt = 0;
function fireStrum(row, root, bytes, source) {
  const now = Date.now();
  const sig = source + ':' + row + ':' + root;
  // 同内容 60ms 节流：固件可能连续推同一和弦，避免一次拨弦触发多音
  if (now - (strumLast.get(sig) || 0) < 60) return;
  strumLast.set(sig, now);
  dispatch('ble-strum', { row, root, bytes: Array.from(bytes || []), source });
  const el = document.getElementById('strumStatus');
  if (el) el.textContent = `拨弦 ${source} · row=${row} · root=${root} · ${nowStr()}`;
}
function feedMusicDriver(tag, bytes) {
  if (!bytes || !bytes.length) return;
  if (tag === 'noti_chord') {
    if (bytes.length < 3) return;
    fireStrum(bytes[0], bytes[2], bytes, 'chord');
  } else if (tag === 'noti_event') {
    if (bytes[0] !== 4) return; // 仅双拨事件承载拨弦语义，其余类型忽略
    fireStrum(bytes[1] === undefined ? null : bytes[1],
              bytes[2] === undefined ? null : bytes[2], bytes, 'event4');
  } else if (tag === 'noti_basic') {
    if (bytes.length < 2) return;
    const now = Date.now();
    if (now - lastMusicInfoAt < 200) return; // 高频通知限流
    lastMusicInfoAt = now;
    lastMusicInfo = { key: bytes[0], bpm: bytes[1], volume: bytes[2], battery: bytes[3] };
    dispatch('ble-music-info', Object.assign({}, lastMusicInfo));
  }
}
function feedFretDriver(tag, bytes) {
  if (tag !== 'noti_frets' || !fretCfg.on || !bytes || bytes.length < 37) return;
  const baseline = fretBaseline(bytes);
  if (baseline === null) return; // 自动学习期不派发，避免把未按的键当按下
  let hits = 0;
  for (let r = 0; r < 12; r++) for (let c = 0; c < 3; c++) {
    const i = r * 3 + c, v = bytes[1 + i];
    if (v === undefined) continue;
    const pressed = fretPressed(v, baseline);
    if (pressed && !fretPrev[i]) { fireFret(r, c, v); hits++; }
    fretPrev[i] = pressed ? 1 : 0;
  }
  const el = document.getElementById('fretStatus');
  if (el) el.textContent = `基线 ${baseline} · 阈值 ${fretCfg.thr} · 本帧边沿 ${hits}`;
}
function sortFretIds(a, b) {
  const [ar, ac] = a.split('-').map(Number), [br, bc] = b.split('-').map(Number);
  return ar - br || ac - bc;
}
function renderFretRules() {
  const box = document.getElementById('fretRules');
  if (!box) return;
  const rules = fretRules();
  const ids = Object.keys(rules).sort(sortFretIds);
  box.innerHTML = ids.length
    ? ids.map(id => `<div class="fret-rule"><span>${id}</span><span>→</span><span>${KEY_LABEL[rules[id]] || rules[id]}</span><button type="button" class="mgbtn ghost tiny" data-fret-del="${id}">删</button></div>`).join('')
    : '<div class="fret-empty">本游戏暂无映射，点「载入推荐」或手动添加</div>';
  box.querySelectorAll('[data-fret-del]').forEach(b => b.addEventListener('click', () => {
    delete rules[b.getAttribute('data-fret-del')];
    const g = fretGameKey();
    if (g) { if (!fretCfg.done) fretCfg.done = {}; fretCfg.done[g] = true; }
    saveFretCfg();
    renderFretRules();
  }));
}
function initFretUI() {
  loadFretCfg();
  migrateBreakoutFret();
  ensureFretPreset();
  const bind = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };
  const g = fretGameKey();
  const preset = FRET_PRESETS[g];

  const rowSel = document.getElementById('fretAddRow');
  const colSel = document.getElementById('fretAddCol');
  const keySel = document.getElementById('fretAddKey');
  if (rowSel) rowSel.innerHTML = Array.from({length: 12}, (_, i) => `<option value="${i + 1}">${i + 1} 行</option>`).join('');
  if (colSel) colSel.innerHTML = Array.from({length: 3}, (_, i) => `<option value="${i + 1}">${i + 1} 列</option>`).join('');
  if (keySel) keySel.innerHTML = FRET_KEYS.map(k => `<option value="${k}">${KEY_LABEL[k] || k}</option>`).join('');

  bind('fretOn', 'change', e => {
    fretCfg.on = e.target.checked;
    saveFretCfg();
    const box = document.getElementById('fretDrive');
    if (box) box.classList.toggle('off', !fretCfg.on);
    if (!fretCfg.on) resetFretState();
  });
  bind('fretPolarity', 'change', e => { fretCfg.polarity = e.target.value; resetFretState(); saveFretCfg(); });
  bind('fretThr', 'change', e => {
    fretCfg.thr = Number.isFinite(+e.target.value) ? Math.max(1, Math.min(255, +e.target.value)) : 1;
    e.target.value = fretCfg.thr;
    saveFretCfg();
  });
  bind('fretPreset', 'click', () => {
    if (!preset) { const el = document.getElementById('fretStatus'); if (el) el.textContent = '本游戏暂无推荐预设'; return; }
    fretCfg.keys[g] = Object.assign({}, preset);
    saveFretCfg();
    renderFretRules();
  });
  bind('fretClear', 'click', () => { fretCfg.keys[g] = {}; saveFretCfg(); renderFretRules(); });
  bind('fretAdd', 'click', () => {
    if (!rowSel || !colSel || !keySel) return;
    const id = rowSel.value + '-' + colSel.value;
    if (!fretCfg.keys[g]) fretCfg.keys[g] = {};
    fretCfg.keys[g][id] = keySel.value;
    saveFretCfg();
    renderFretRules();
  });

  const onEl = document.getElementById('fretOn'); if (onEl) onEl.checked = fretCfg.on;
  const polEl = document.getElementById('fretPolarity'); if (polEl) polEl.value = fretCfg.polarity;
  const thrEl = document.getElementById('fretThr'); if (thrEl) thrEl.value = fretCfg.thr;
  const box = document.getElementById('fretDrive'); if (box) box.classList.toggle('off', !fretCfg.on);
  renderFretRules();
}

// TLVC 回包/通知帧 → 结构化条目 + 事件派发（游戏可监听 ble-notice / device-reply）
function renderReplyEntry(tag, tagBytes, text) {
  const isNoti = typeof tag === 'string' && tag.startsWith('noti_');
  const isEnum = tagBytes && tagBytes.length === 1 && tag.charCodeAt(0) < 32;
  const title = isNoti ? `[noti] ${tag}`
    : isEnum ? `[enum] 0x${tagBytes[0].toString(16).padStart(2, '0')}`
    : `[native] ${tag || '(unknown)'}`;
  const bytes = textToBytes(text);
  const hex = bytesToHex(bytes, 128);
  const parsed = parseBleReplyValue(tag, text);
  let rows = null;
  if (parsed) {
    rows = splitTopLevelFields(parsed).map(field => {
      const eq = field.indexOf('=');
      return eq > 0 ? [field.slice(0, eq).trim(), field.slice(eq + 1).trim()] : ['', field];
    });
  } else if (isPrintableAscii(text) && text.trim()) {
    rows = [['text', text.trim().slice(0, 200)]];
  }
  // 输入驱动先运行：指板自动极性学习依赖逐帧采样，须在字节标注之前完成
  if (isNoti) {
    feedPickDriver(tag, bytes);
    feedFretDriver(tag, bytes);
    feedMusicDriver(tag, bytes);
  }
  // 通知附「下标:值 / 字节含义」视图，供按键映射配置字节位置（每排 4 格：0~3 / 4~7 / …）
  // 三类主要通知按固件结构体逐字节注释；其余通知保留通用字节串。上限 64 防刷屏。
  if (isNoti && bytes.length) {
    const info = describeNotify(tag, bytes);
    if (info) {
      rows = [['字节', { cells: info.cells, ellipsis: info.ellipsis }]].concat(info.rows, rows || []);
    } else {
      const idxLine = Array.from(bytes.slice(0, 64), (v, i) => `${i}:${v.toString(16).padStart(2, '0')}`).join(' ');
      rows = [['字节', idxLine + (bytes.length > 64 ? ' …' : '')]].concat(rows || []);
    }
  }
  pushEntry(title, hex, rows, isNoti ? 'noti' : '');
  if (isNoti) {
    const hits = applyKeyMapping(tag, bytes);
    dispatch('ble-notice', { tag, text, bytes, hits });
  } else {
    dispatch('device-reply', { tag, text });
  }
}

/* ---------- 入向帧累积 + 解析（0xA101 通知） ---------- */
let bleInBuf = new Uint8Array(0);

function processIncoming(chunk) {
  checkAuthExpiry();  // 后台标签页定时器可能被节流，收帧时再兜底检查一次
  if (!bleKey) {
    bleSetStatus('密钥未解锁或已到期，请重新点「解锁」', 'err');
    return [];
  }
  const merged = new Uint8Array(bleInBuf.length + chunk.length);
  merged.set(bleInBuf, 0);
  merged.set(chunk, bleInBuf.length);
  const { frames, rest } = tlvcParse(merged, bleKey);
  bleInBuf = rest;
  for (const f of frames) renderReplyEntry(f.tag, f.tagBytes, f.text);
  return frames;
}

/* =====================================================================
 * BLE 连接（仅订阅通知，绝不写命令）
 * ===================================================================== */
let bleDevice = null;
let bleServer = null;
let bleNotifyChar = null;
let bleConnected = false;
let bleDeviceName = '';
let connGen = 0;  // 连接代际：防止旧的 disconnected 回调干扰新连接

function bleSetStatus(text, cls) {
  const el = document.getElementById('bleStatus');
  if (el) {
    el.textContent = text;
    el.className = 'ble-status' + (cls ? ' ' + cls : '');
  }
  const nameEl = document.getElementById('bleDeviceName');
  if (nameEl) nameEl.textContent = bleConnected ? bleDeviceName : '—';
  const dot = document.getElementById('mgble-dot');
  if (dot) dot.classList.toggle('on', bleConnected);
  const connBtn = document.getElementById('btnBleConnect');
  const discBtn = document.getElementById('btnBleDisconnect');
  if (connBtn) connBtn.classList.toggle('hidden', bleConnected);
  if (discBtn) discBtn.classList.toggle('hidden', !bleConnected);
  dispatch('ble-connection-state', { connected: bleConnected, name: bleDeviceName });
}

function onDisconnected() {
  bleConnected = false;
  bleNotifyChar = bleServer = null;
  bleInBuf = new Uint8Array(0);
  resetPickState();
  resetFretState();
  bleSetStatus('已断开（设备可能已被其它页面/应用占用）', '');
}

// GATT 链路建立后取服务/特征，带短重试（链路刚连上偶发未就绪）
async function gattSetup(device) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(BLE_SERVICE_UUID);
      const notifyChar = await service.getCharacteristic(BLE_NOTIFY_UUID);
      await notifyChar.startNotifications();
      return { server, notifyChar };
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (attempt < 2 && /disconnect|not ready|retrieve service|gatt/i.test(msg)) {
        await new Promise(r => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw new Error('GATT 连接重试失败');
}

async function bleScanAndConnect() {
  if (!navigator.bluetooth) {
    bleSetStatus('不支持 Web Bluetooth', 'err');
    return;
  }
  const gen = ++connGen;
  try {
    bleSetStatus('请选择设备（扫描 LiberLive C/U 系列…）', '');
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: BLE_NAME_PREFIX }],
      optionalServices: [BLE_SERVICE_UUID],
    });
    if (!device || gen !== connGen) return;
    bleDevice = device;
    bleDeviceName = device.name || '(未知)';

    const { server, notifyChar } = await gattSetup(device);
    if (gen !== connGen) return; // 期间发起了新连接，放弃本次结果
    bleServer = server;
    bleNotifyChar = notifyChar;

    // 断开监听只挂一次，且只处理当前代际
    bleDevice.addEventListener('gattserverdisconnected', () => {
      if (gen === connGen) onDisconnected();
    });
    bleNotifyChar.addEventListener('characteristicvaluechanged', (e) => {
      if (gen !== connGen) return;
      const v = e.target.value;
      processIncoming(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    });

    bleConnected = true;
    bleSetStatus('已连接 ' + bleDeviceName + ' · 正在接收通知', 'ok');
  } catch (e) {
    if (gen !== connGen) return;
    const msg = (e && e.message) ? e.message : String(e);
    if (/User cancelled|cancelled/i.test(msg)) {
      bleSetStatus('已取消选择', '');
    } else if (/disconnect|retrieve service|occupied|in use/i.test(msg)) {
      bleSetStatus('连接被拒绝：设备可能已被其它标签页/应用占用，请关闭其它 BLE 连接后重试', 'err');
    } else {
      bleSetStatus('连接失败：' + msg, 'err');
    }
    bleConnected = false;
    bleNotifyChar = bleServer = null;
  }
}

async function bleDisconnect() {
  connGen++; // 让在途的连接/回调失效
  try {
    if (bleDevice && bleDevice.gatt && bleDevice.gatt.connected) {
      await bleDevice.gatt.disconnect();
    }
  } catch (e) { /* 忽略断开异常 */ }
  onDisconnected();
  bleSetStatus('已断开', '');
}

/* =====================================================================
 * 密钥 UI：密文解锁 + 本机记忆
 * ===================================================================== */
const AUTH_EXPIRED_MSG = '授权已到期（72 小时），请重新联系管理员获取密文和口令';
function keyStatus(text, err) {
  const el = document.getElementById('keyStatus');
  if (el) {
    el.textContent = text;
    el.className = 'ble-hint' + (err ? ' err' : '');
  }
}
function expireAuth() {
  bleKey = null;
  keyUnlockedAt = 0;
  lastAuthMinute = -1;
  try { localStorage.removeItem(KEY_STORE); } catch (e) { /* 忽略 */ }
  // 清空输入框与勾选，逼对方必须重新输入管理员新发的密文
  ['bleKeyEnc'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const remember = document.getElementById('keyRemember');
  if (remember) remember.checked = false;
  keyStatus(AUTH_EXPIRED_MSG, true);
}
function authRemainText() {
  if (!bleKey || !keyUnlockedAt) return '未解锁';
  const left = AUTH_TTL_MS - (Date.now() - keyUnlockedAt);
  const h = Math.floor(left / 3600000);
  const m = Math.floor((left % 3600000) / 60000);
  return '已解锁 · 剩余 ' + h + ' 小时 ' + m + ' 分';
}
let lastAuthMinute = -1;
function checkAuthExpiry() {
  if (!bleKey || !keyUnlockedAt) return false;
  if (Date.now() - keyUnlockedAt < AUTH_TTL_MS) {
    const minute = Math.floor(Date.now() / 60000);
    if (minute !== lastAuthMinute) {  // 通知帧高频到达，状态文本每分钟刷一次即可
      lastAuthMinute = minute;
      keyStatus(authRemainText(), false);
    }
    return false;
  }
  expireAuth();
  return true;
}
async function unlockKey(enc, remember) {
  try {
    const { key, issuedAt } = await decryptKey(enc);
    // 到期锚点来自密文内嵌的发放时间，重复点「解锁」不会重置；已过期则直接拒绝
    if (!issuedAt || Date.now() - issuedAt >= AUTH_TTL_MS) {
      expireAuth();
      return false;
    }
    bleKey = key;
    keyUnlockedAt = issuedAt;
    lastAuthMinute = -1;
    keyStatus(authRemainText() + (remember ? '（已记住此设备）' : ''), false);
    if (remember) {
      try { localStorage.setItem(KEY_STORE, JSON.stringify({ enc })); } catch (e) { /* 隐私模式忽略 */ }
    }
    return true;
  } catch (e) {
    bleKey = null;
    keyUnlockedAt = 0;
    keyStatus('解锁失败：' + ((e && e.message) ? e.message : String(e)), true);
    return false;
  }
}
function bindKeyUI() {
  const $ = id => document.getElementById(id);
  const val = id => { const el = $(id); return el ? String(el.value).trim() : ''; };

  const unlockBtn = $('btnKeyUnlock');
  if (unlockBtn) unlockBtn.addEventListener('click', () => unlockKey(val('bleKeyEnc'), !!($('keyRemember') && $('keyRemember').checked)));
  const clearBtn = $('btnKeyClear');
  if (clearBtn) clearBtn.addEventListener('click', () => {
    bleKey = null;
    keyUnlockedAt = 0;
    try { localStorage.removeItem(KEY_STORE); } catch (e) { /* 忽略 */ }
    ['bleKeyEnc', 'keyGenPlain', 'keyGenOut'].forEach(id => { if ($(id)) $(id).value = ''; });
    if ($('keyRemember')) $('keyRemember').checked = false;
    keyStatus('已清除，请重新输入密文', false);
  });
  const genBtn = $('btnKeyGen');
  if (genBtn) genBtn.addEventListener('click', async () => {
    try {
      const enc = await encryptKey(hexToKey(val('keyGenPlain')));
      if ($('keyGenOut')) $('keyGenOut').textContent = enc;
      if ($('bleKeyEnc')) $('bleKeyEnc').value = enc;
      keyStatus('密文已生成并填入上方，点「解锁」即可', false);
    } catch (e) {
      if ($('keyGenOut')) $('keyGenOut').textContent = '生成失败：' + ((e && e.message) ? e.message : String(e));
    }
  });

  // 本机记忆：自动回填并解锁。到期判断只看密文内嵌时间戳（unlockKey 内部处理），
  // localStorage 里不再存 unlockedAt，避免被本机篡改续期
  try {
    const raw = localStorage.getItem(KEY_STORE);
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && obj.enc) {
        if ($('bleKeyEnc')) $('bleKeyEnc').value = obj.enc;
        if ($('keyRemember')) $('keyRemember').checked = true;
        unlockKey(obj.enc, true);
      }
    }
  } catch (e) { keyStatus('记忆密钥读取失败，请重新输入密文', true); }

  // 页面长时间不关也要到期：每 30s 检查一次
  setInterval(checkAuthExpiry, 30000);
}

/* =====================================================================
 * 事件绑定 + 对外 API + 自动注入
 * ===================================================================== */
function bindUI() {
  bindKeyUI();
  const on = (id, ev, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener(ev, fn);
  };

  on('btnBleConnect', 'click', bleScanAndConnect);
  on('btnBleDisconnect', 'click', bleDisconnect);

  // 按键映射规则 + 拨片直连
  loadKeyMap();
  renderMapList();
  initPickUI();
  initFretUI();
  on('btnMapAdd', 'click', () => {
    const val = (id) => { const el = document.getElementById(id); return el ? el.value : ''; };
    keyRules.push({
      tag: val('mapTag') || 'noti_picks',
      idx: Math.max(0, parseInt(val('mapIdx'), 10) || 0),
      op: val('mapOp') || 'eq',
      val: Math.max(0, Math.min(255, parseInt(val('mapVal'), 10) || 0)),
      key: val('mapKey') || 'ArrowUp',
      on: true,
    });
    saveKeyMap();
    renderMapList();
    const lastEl = document.getElementById('mapLast');
    if (lastEl) lastEl.textContent = '规则已添加（自动保存到本机）';
  });

  on('btnClear', 'click', () => {
    const parsedView = document.getElementById('bleParsedView');
    const parsedCountEl = document.getElementById('parsedCount');
    PARSED_SLOTS.clear();
    if (parsedView) {
      parsedView.innerHTML = '<div class="parsed-empty">按类别固定展示，最新数据原地刷新<br>连接设备后，收到的主动通知显示在这里</div>';
    }
    if (parsedCountEl) parsedCountEl.textContent = '0 条';
    const lastEl = document.getElementById('mapLast');
    if (lastEl) lastEl.textContent = '等待通知…';
  });

  // 环境自检提示
  if (!navigator.bluetooth) {
    bleSetStatus('当前环境不支持 Web Bluetooth', 'err');
  }
}

// 对外 API：被动接收通知，游戏可订阅 window 事件（ble-notice / ble-connection-state）
window.MiniGameBLE = {
  get connected() { return IN_FRAME ? slaveState.connected : bleConnected; },
  get deviceName() { return IN_FRAME ? slaveState.name : bleDeviceName; },
  get keyRules() { return keyRules.slice(); },
  reloadKeyMap: () => { loadKeyMap(); renderMapList(); },
  get pickEnabled() { return pickCfg.on; },
  get pickKeys() { return Object.assign({}, activePickKeys()); },
  get pickState() {
    return pickCh.map((s) => s ? { angle: s.angle, pos: s.pos, vel: s.vel, trig: s.trig } : null);
  },
  get fretEnabled() { return fretCfg.on; },
  get fretState() {
    return { game: fretGameKey(), baseline: fretLearn.baseline, polarity: fretCfg.polarity, rules: Object.assign({}, fretRules()) };
  },
  fretPreset: () => { const b = document.getElementById('fretPreset'); if (b) b.click(); },
  get musicInfo() { return Object.assign({}, IN_FRAME ? slaveState.musicInfo : lastMusicInfo); },
  toggle: () => {
    if (IN_FRAME) { try { window.parent.postMessage({ __mgbleRelay: 1, kind: 'toggle' }, '*'); } catch (e) {} return; }
    const t = document.getElementById('mgble-toggle'); if (t) t.click();
  },
};

// ---------- iframe 从属模式：接收顶层转发的事件/按键/状态 ----------
function installSlave() {
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__mgbleRelay !== 1) return;
    if (d.kind === 'state') {
      const p = d.payload || {};
      slaveState.connected = !!p.connected;
      slaveState.name = p.name || '';
      slaveState.musicInfo = p.musicInfo || {};
      return;
    }
    if (d.kind === 'event') {
      const p = d.payload || {};
      if (p.name === 'ble-connection-state' && p.detail) {
        slaveState.connected = !!p.detail.connected;
        slaveState.name = p.detail.name || '';
      }
      if (p.name === 'ble-music-info' && p.detail) slaveState.musicInfo = Object.assign({}, p.detail);
      if (typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
        window.dispatchEvent(new CustomEvent(p.name, { detail: p.detail }));
      }
      return;
    }
    if (d.kind === 'key') {
      const p = d.payload || {};
      const fire = (type) => {
        try {
          const ev = new KeyboardEvent(type, { key: p.key, bubbles: true, cancelable: true });
          document.dispatchEvent(ev);
        } catch (err) {
          const ev = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(ev, 'key', { value: p.key });
          document.dispatchEvent(ev);
        }
      };
      // 顶层 fireKey 是按压时长的唯一权威：短按＝定时 keyup，蓄力类＝拨片松开才 keyup。
      // 这里只按 payload 的 type 原样派发，绝不再二次补发 keyup，否则按压时长翻倍。
      fire(p.type === 'keyup' ? 'keyup' : 'keydown');
    }
  });
  // 拦截游戏页「返回大厅」：在 iframe 内不能改顶层 DOM，改为通知宿主关闭内嵌层
  document.addEventListener('click', (e) => {
    const link = e.target && e.target.closest && e.target.closest('.back-link');
    if (!link) return;
    e.preventDefault();
    try { window.parent.postMessage({ __mgbleNav: 1, action: 'back' }, '*'); } catch (err) {}
  }, true);
  // iframe 就绪后主动向宿主报到，宿主随即下发当前连接状态
  try { window.parent.postMessage({ __mgbleRelay: 1, kind: 'ready' }, '*'); } catch (e) {}
}

// 顶层：iframe 子页报到后下发当前状态；响应从属页 toggle 请求
function installHostRelay() {
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.__mgbleRelay !== 1) return;
    const frame = typeof document !== 'undefined' && document.getElementById('mgble-game-frame');
    // game-change 由顶层导航脚本自己发出（source 是顶层 window），其余消息来自 iframe
    if (d.kind !== 'game-change' && (!frame || e.source !== frame.contentWindow)) return;
    if (d.kind === 'ready' || d.kind === 'state-request') {
      relayToFrame('state', { connected: bleConnected, name: bleDeviceName, musicInfo: Object.assign({}, lastMusicInfo) });
    } else if (d.kind === 'game-change') {
      setActiveGame(d.game || '');
      relayToFrame('state', { connected: bleConnected, name: bleDeviceName, musicInfo: Object.assign({}, lastMusicInfo) });
    } else if (d.kind === 'toggle') {
      const t = document.getElementById('mgble-toggle'); if (t) t.click();
    }
  });
}

// 自动注入（脚本置于 </body> 前，body 已就绪；兜底走 DOMContentLoaded）
if (typeof document !== 'undefined') {
  const boot = () => {
    if (IN_FRAME) installSlave();
    else { injectSidebar(); bindUI(); installHostRelay(); }
  };
  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);
}
