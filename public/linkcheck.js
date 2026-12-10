// Link detection, shared by the page (blocks before sending) and the server
// (blocks anything that gets past the page). Both use this exact file, so a
// normal visitor is never punished by the server for something the page let
// through.
//
// It catches the usual spam tricks: http/www, bare domains like example.com,
// t.me/handles, IP addresses, full-width letters, hidden zero-width
// characters, and "example dot com" or "example [.] com". A determined person
// can still spell a link out in words; reports cover that.

// Domain endings spammers use. Endings that are also common English words
// (.in .me .to .so .is .us .it .at .be .do .go .my .no .am .on) are left out
// so "ok.so" or "log.in" in normal chat aren't blocked; with a path
// (t.me/abc) or www, any ending counts.
const TLDS = [
  "com", "net", "org", "io", "co", "ly", "gg", "app", "dev", "xyz", "info", "biz",
  "link", "site", "online", "live", "tk", "ml", "ga", "cf", "gq", "top", "club",
  "shop", "store", "ai", "uk", "ca", "de", "fr", "nl", "eu", "pw", "ws", "cn", "ru",
  "jp", "kr", "br", "au", "pk", "bd", "ph", "vn", "tr", "ir", "sh", "lol", "fun",
  "vip", "win", "bet", "cam", "chat", "click", "life", "world", "space", "tech",
  "page", "email", "games", "money", "news", "pro", "sex", "porn", "xxx", "onion",
  "bio", "mobi", "zip", "mov", "tv", "cc", "gl", "gd", "ee", "su", "icu", "buzz",
  "monster", "rest", "cyou", "sbs", "cfd", "quest", "fyi", "wtf",
].join("|");

const PATTERNS = [
  /\b(?:https?|ftp):\/\//, // http://, https://
  /\bwww\./, // www.example
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,12}\/\S/, // any domain followed by a path: t.me/x, wa.me/123
  new RegExp(`\\b[a-z0-9-]{2,}(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})\\b`), // example.com, sub.example.co
  /\b(?:t|wa)\.me\b/, // Telegram and WhatsApp short links
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/, // IP addresses
];

function normalize(text) {
  return String(text)
    .normalize("NFKC") // full-width "ｅｘａｍｐｌｅ．ｃｏｍ" → "example.com"
    .toLowerCase()
    .replace(/[​-‏⁠﻿­]/g, "") // invisible characters
    .replace(/[。｡․‧∙・]/g, ".") // dot look-alikes
    .replace(/\s*[[({<]\s*(?:dot|\.)\s*[\])}>]\s*/g, ".") // example [.] com, example (dot) com
    .replace(/\s+dot\s+(?=[a-z])/g, ".") // example dot com
    .replace(/\s+\.\s*(?=[a-z0-9])/g, "."); // example .com, example . com
}

export function hasLink(text) {
  const t = normalize(text);
  return PATTERNS.some((re) => re.test(t));
}
