import { randomBytes, scryptSync } from "node:crypto";
import { createReadStream } from "node:fs";

if (process.argv.length > 2) throw new Error("Passwords are not accepted as command-line arguments");
const passwordFile = process.env.SAQ_PASSWORD_FILE;
let password = process.env.SAQ_PASSWORD;
if (passwordFile && password !== undefined) throw new Error("Choose SAQ_PASSWORD_FILE or SAQ_PASSWORD, not both");
if (password === undefined) {
  if (!passwordFile && process.stdin.isTTY) throw new Error("Use SAQ_PASSWORD_FILE, SAQ_PASSWORD, or pipe a password through stdin");
  const source = passwordFile ? createReadStream(passwordFile) : process.stdin;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of source) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 1024) throw new Error("Password input is too long");
    chunks.push(bytes);
  }
  password = Buffer.concat(chunks).toString("utf8");
}
password = password.replace(/\r?\n$/, "");
if (Buffer.byteLength(password, "utf8") > 1024) throw new Error("Password input is too long");
if (password.length < 12) throw new Error("Use a password of at least 12 characters");
const salt = randomBytes(16).toString("hex");
console.log(`scrypt:${salt}:${scryptSync(password, salt, 64).toString("hex")}`);
