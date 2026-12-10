// Unit test for the link checker: node test/linkcheck.test.js
import { hasLink } from "../public/linkcheck.js";

const blocked = [
  "go to https://example.com", "http://x.y", "www.google.com", "visit example.com",
  "EXAMPLE.COM", "my site: shop.example.co", "t.me/freegifts", "wa.me/919999999999",
  "join t.me", "bit.ly/abc", "discord.gg/xyz", "example dot com", "example [.] com",
  "example (dot) com", "example . com", "example .com", "ｅｘａｍｐｌｅ．ｃｏｍ",
  "exa​mple.com", "example。com", "192.168.1.10", "onlyfans.com/me", "insta.app",
  "free-gifts.xyz", "check mysite.in/offer",
];
const allowed = [
  "hi", "hello! how are you?", "ok.so what now", "log.in later", "I'm tired. Come on",
  "e.g. this", "i.e. that", "pi is 3.14", "lol...", "wait.. what", "5.5 out of 10",
  "This is fine. Info later?", "Mr.Smith", "U.S. is big", "yes/no", "and/or",
  "my name.is Sam", "see you.tomorrow", "I'm 20. you?", "haha.ok", "dot is my cat",
];

let failed = 0;
for (const s of blocked) if (!hasLink(s)) { failed++; console.log("MISSED  ", JSON.stringify(s)); }
for (const s of allowed) if (hasLink(s)) { failed++; console.log("FALSE + ", JSON.stringify(s)); }
console.log(`${blocked.length} links, ${allowed.length} normal messages: ${failed ? failed + " wrong" : "all correct"}`);
process.exit(failed ? 1 : 0);
