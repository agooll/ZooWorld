import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import test from "node:test";
import {
  decodeRfc2047,
  fetchNewEmails,
  parseRawEmailMessage,
  probeEmailConnection,
  sendSmtpEmail,
} from "./email-client.ts";

test("parseRawEmailMessage decodes RFC2047 UTF-8 headers, multipart body, and attachment names", () => {
  const subjectB64 = Buffer.from("项目周报确认", "utf8").toString("base64");
  const bodyB64 = Buffer.from("你好，这是本机 QQ 邮箱测试正文。", "utf8").toString("base64");
  const raw = Buffer.from(
    [
      `From: "=?UTF-8?B?${Buffer.from("张三", "utf8").toString("base64")}?=" <boss@qq.com>`,
      `Subject: =?UTF-8?B?${subjectB64}?=`,
      "Message-ID: <msg-101@qq.com>",
      'Content-Type: multipart/mixed; boundary="bnd-01"',
      "",
      "--bnd-01",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      bodyB64,
      "--bnd-01",
      'Content-Disposition: attachment; filename="invoice_2026.pdf"',
      "Content-Type: application/pdf",
      "",
      "JVBERi0=",
      "--bnd-01--",
      "",
    ].join("\r\n"),
    "utf8",
  );

  const parsed = parseRawEmailMessage(raw, 42);
  assert.equal(parsed.uid, 42);
  assert.equal(parsed.fromAddress, "boss@qq.com");
  assert.equal(parsed.fromName, "张三");
  assert.equal(parsed.subject, "项目周报确认");
  assert.equal(parsed.messageId, "<msg-101@qq.com>");
  assert.equal(parsed.text, "你好，这是本机 QQ 邮箱测试正文。");
  assert.deepEqual(parsed.attachmentNames, ["invoice_2026.pdf"]);
  assert.equal(decodeRfc2047("Re: =?UTF-8?Q?=E6=B5=8B=E8=AF=95?="), "Re: 测试");
});

test("IMAP fetchNewEmails, probeEmailConnection, and sendSmtpEmail work cleanly end-to-end", async () => {
  const sampleEmail = Buffer.from(
    [
      "From: Alice <alice@example.com>",
      "Subject: QQ Mail Test",
      "Message-ID: <qq-88@qq.com>",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "请帮我整理今天的新需求。",
    ].join("\r\n"),
    "utf8",
  );

  const imapServer = createServer((socket) => {
    socket.on("error", () => {});
    socket.write("* OK Mock IMAP ready\r\n");
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const space = line.indexOf(" ");
        const tag = space > 0 ? line.slice(0, space) : "a";
        const cmd = space > 0 ? line.slice(space + 1) : line;

        if (/^LOGIN\b/i.test(cmd)) {
          socket.write(`${tag} OK LOGIN completed\r\n`);
        } else if (/^SELECT INBOX/i.test(cmd)) {
          socket.write("* 3 EXISTS\r\n");
          socket.write(`${tag} OK SELECT completed\r\n`);
        } else if (/^UID SEARCH UNSEEN/i.test(cmd)) {
          socket.write("* SEARCH 15\r\n");
          socket.write(`${tag} OK SEARCH completed\r\n`);
        } else if (/^UID SEARCH (ALL|UID )/i.test(cmd)) {
          socket.write("* SEARCH 12 15\r\n");
          socket.write(`${tag} OK SEARCH completed\r\n`);
        } else if (/^UID FETCH 15/i.test(cmd)) {
          socket.write(`* 3 FETCH (UID 15 BODY[] {${sampleEmail.length}}\r\n`);
          socket.write(sampleEmail);
          socket.write(")\r\n");
          socket.write(`${tag} OK FETCH completed\r\n`);
        } else if (/^z999 LOGOUT/i.test(line)) {
          socket.write("* BYE\r\nz999 OK LOGOUT completed\r\n");
          socket.end();
        } else {
          socket.write(`${tag} OK\r\n`);
        }
      }
    });
  });

  const sentDataBlocks: string[] = [];
  const smtpServer = createServer((socket) => {
    socket.on("error", () => {});
    socket.write("220 Mock SMTP ready\r\n");
    let buf = "";
    let step = "cmd";
    let authStage = 0;
    let currentData = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (buf.includes("\r\n")) {
        const idx = buf.indexOf("\r\n");
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (step === "data") {
          if (line === ".") {
            sentDataBlocks.push(currentData);
            currentData = "";
            step = "cmd";
            socket.write("250 2.0.0 OK queued\r\n");
          } else {
            currentData += `${line}\r\n`;
          }
          continue;
        }
        if (step === "auth") {
          if (authStage === 0) {
            authStage = 1;
            socket.write("334 UGFzc3dvcmQ6\r\n");
          } else {
            step = "cmd";
            authStage = 0;
            socket.write("235 Authentication successful\r\n");
          }
          continue;
        }
        if (/^EHLO/i.test(line)) socket.write("250-mock\r\n250 AUTH LOGIN\r\n");
        else if (/^AUTH LOGIN/i.test(line)) {
          step = "auth";
          authStage = 0;
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (/^MAIL FROM:/i.test(line) || /^RCPT TO:/i.test(line)) {
          socket.write("250 OK\r\n");
        } else if (/^DATA/i.test(line)) {
          step = "data";
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (/^QUIT/i.test(line)) {
          socket.write("221 Bye\r\n");
          socket.end();
        }
      }
    });
  });

  await Promise.all([
    new Promise<void>((resolve) => imapServer.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => smtpServer.listen(0, "127.0.0.1", resolve)),
  ]);

  try {
    const imapPort = (imapServer.address() as AddressInfo).port;
    const smtpPort = (smtpServer.address() as AddressInfo).port;
    const cfg = {
      emailAddress: "me@qq.com",
      password: "auth-code-16",
      imapHost: "127.0.0.1",
      imapPort,
      imapTls: false,
      smtpHost: "127.0.0.1",
      smtpPort,
      smtpTls: false,
    };

    const probe = await probeEmailConnection(cfg);
    assert.equal(probe.ok, true);
    assert.equal(probe.inboxTotal, 3);
    assert.equal(probe.unreadCount, 1);

    const polled = await fetchNewEmails(cfg, 12);
    assert.equal(polled.maxUid, 15);
    assert.equal(polled.emails.length, 1);
    assert.equal(polled.emails[0]?.fromAddress, "alice@example.com");
    assert.match(polled.emails[0]?.text ?? "", /请帮我整理今天的新需求/);

    await sendSmtpEmail(cfg, {
      to: "alice@example.com\r\nBcc: attacker@evil.com",
      subject: "Re: QQ Mail Test",
      text: "收到，已整理完毕！",
      inReplyTo: "<qq-88@qq.com>",
    });
    assert.equal(sentDataBlocks.length, 1);
    assert.match(sentDataBlocks[0]!, /From: <me@qq\.com>/);
    assert.doesNotMatch(sentDataBlocks[0]!, /\r\nBcc:/i);
    assert.match(sentDataBlocks[0]!, /In-Reply-To: <qq-88@qq\.com>/);
  } finally {
    await new Promise<void>((resolve) => imapServer.close(() => resolve()));
    await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
  }
});
