import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, stat, utimes, writeFile, readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SITE_MAIL_FILES, ensureSiteMailFiles, siteMailBinds } from "../src/site-mail.js";

const hasPhp = spawnSync("php", ["--version"]).status === 0;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hp-site-mail-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("site mail files", () => {
  it("siteMailBinds lists exactly the three read-only binds", () => {
    expect(siteMailBinds("/d")).toEqual([
      "/d/hp-mail.php:/var/www/html/wp-content/mu-plugins/hp-mail.php:ro",
      "/d/hp-mail.ini:/usr/local/etc/php/conf.d/zz-hp-mail.ini:ro",
      "/d/hp-sendmail.php:/usr/local/lib/hp-mail/hp-sendmail.php:ro",
    ]);
  });

  it("mu-plugin is a default that a later SMTP plugin overrides", () => {
    const plugin = SITE_MAIL_FILES["hp-mail.php"];
    expect(plugin).toContain("PHP_INT_MIN");
    expect(plugin).toContain("$m->Host = 'hp-mail'");
    expect(plugin).toContain("addReplyTo");
    expect(SITE_MAIL_FILES["hp-mail.ini"]).toBe(
      'sendmail_path = "/usr/local/bin/php -n /usr/local/lib/hp-mail/hp-sendmail.php"\n',
    );
  });

  it("the sendmail program reads each recipient of a To, Cc or Bcc line by entry, not every x@y token of the line (#284)", () => {
    const program = SITE_MAIL_FILES["hp-sendmail.php"];
    // The old reading took every token of the whole header value, a display name and a comment included.
    expect(program).not.toMatch(/preg_match_all\([^\n]*\$h\[2\]/);
    expect(program).toContain("hp_rcpts($h[2])");
    // A list written with `;` ends its entries there too, outside a quoted string and a comment.
    expect(program).toContain("elseif ($c === ',' || $c === ';')");
    // It still runs under `php -n` with core functions only, and a CR or LF in an address is still refused.
    expect(program).toContain("function hp_addr($a)");
    expect(program).toContain("hp_addr($r)");
  });

  it("ensureSiteMailFiles writes 0644 under umask 0007 and rewrites in place", async () => {
    const dir = path.join(await tempDir(), "site-mail");
    const previous = process.umask(0o007);
    try {
      await ensureSiteMailFiles(dir);
      expect((await stat(dir)).mode & 0o777).toBe(0o755);
      for (const name of Object.keys(SITE_MAIL_FILES)) {
        expect((await stat(path.join(dir, name))).mode & 0o777).toBe(0o644);
      }

      const file = path.join(dir, "hp-mail.php");
      const inode = (await stat(file)).ino;
      await writeFile(file, "tampered");
      await ensureSiteMailFiles(dir);
      expect((await stat(file)).ino).toBe(inode);
      expect(await readFile(file, "utf8")).toBe(SITE_MAIL_FILES["hp-mail.php"]);

      const past = new Date(Date.now() - 60_000);
      await utimes(file, past, past);
      const before = (await stat(file)).mtimeMs;
      await ensureSiteMailFiles(dir);
      expect((await stat(file)).mtimeMs).toBe(before);
    } finally {
      process.umask(previous);
    }
  });
});

interface FakeSmtp {
  readonly port: number;
  readonly commands: string[];
  readonly data: string[];
}

async function fakeSmtp(endOfDataReply: string): Promise<FakeSmtp> {
  const state: FakeSmtp = { port: 0, commands: [], data: [] };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    // The shim may reset right after QUIT; the tests assert on what was received, so a reset is not a failure.
    socket.on("error", () => undefined);
    let buffer = "";
    let inData = false;
    socket.write("220 fake\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) return;
          state.data.push(buffer.slice(0, end));
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write(`${endOfDataReply}\r\n`);
          continue;
        }
        const eol = buffer.indexOf("\r\n");
        if (eol === -1) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        state.commands.push(line);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "DATA") {
          inData = true;
          socket.write("354 go\r\n");
        } else if (verb === "QUIT") {
          socket.end("221 bye\r\n");
        } else {
          socket.write("250 ok\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => {
    sockets.forEach((s) => s.destroy());
    server.close(() => resolve());
  }));
  return { ...state, port: (server.address() as net.AddressInfo).port, commands: state.commands, data: state.data };
}

async function runShim(
  port: number,
  message: string,
  args: string[] = [],
): Promise<{ code: number | null; stderr: string }> {
  const dir = await tempDir();
  const script = path.join(dir, "hp-sendmail.php");
  await writeFile(script, SITE_MAIL_FILES["hp-sendmail.php"]);
  const child = spawn("php", ["-n", script, ...args], {
    env: { ...process.env, HP_MAIL_HOST: "127.0.0.1", HP_MAIL_PORT: String(port) },
  });
  let stderr = "";
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
  child.stdin.end(message);
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, stderr };
}

describe("sendmail shim (real php)", () => {
  const message = "To: a@x.it\r\nCc: b@x.it\r\nBcc: c@x.it\r\nSubject: s\r\n\r\n.hello";

  it.skipIf(!hasPhp)("delivers to To, Cc and Bcc, drops Bcc and dot-stuffs", async () => {
    const smtp = await fakeSmtp("250 queued");
    const result = await runShim(smtp.port, message, ["-f", "noreply@x.it"]);
    expect(result.code).toBe(0);
    expect(smtp.commands).toContain("MAIL FROM:<noreply@x.it>");
    for (const r of ["a", "b", "c"]) {
      expect(smtp.commands).toContain(`RCPT TO:<${r}@x.it>`);
    }
    expect(smtp.data[0]).not.toMatch(/^bcc:/im);
    expect(smtp.data[0]).toContain("Cc: b@x.it");
    expect(smtp.data[0]).toContain("\r\n\r\n..hello");
  });

  it.skipIf(!hasPhp)("exits 1 when the server refuses the message", async () => {
    const smtp = await fakeSmtp("451 try later");
    const result = await runShim(smtp.port, message);
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain("hello");
  });

  // The recipients the program hands to the server (RCPT TO), in order.
  async function recipientsOf(headers: string, args: string[] = []): Promise<string[]> {
    const smtp = await fakeSmtp("250 queued");
    const result = await runShim(smtp.port, `${headers}\r\nSubject: s\r\n\r\nhello`, args);
    expect(result.code).toBe(0);
    return smtp.commands.filter((c) => c.startsWith("RCPT TO:")).map((c) => c.slice("RCPT TO:<".length, -1));
  }

  describe("recipients of a To, Cc or Bcc line (#284)", () => {
    it.skipIf(!hasPhp)("mails only the address in angle brackets when a quoted display name holds another one", async () => {
      expect(await recipientsOf('To: "Old Shop (info@old.example)" <info@new.example>')).toEqual(["info@new.example"]);
      expect(await recipientsOf('To: "info@old.example" <info@new.example>')).toEqual(["info@new.example"]);
      // A comma inside the quoted name does not end the entry, and a quoted pair does not end the name.
      expect(await recipientsOf('To: "Doe, Jane info@old.example" <jane@new.example>, b@y.example')).toEqual(["jane@new.example", "b@y.example"]);
      expect(await recipientsOf('Cc: "Say \\"hi\\" info@old.example" <info@new.example>')).toEqual(["info@new.example"]);
    });

    it.skipIf(!hasPhp)("adds no recipient for an address in a comment, and keeps the address next to it", async () => {
      expect(await recipientsOf("To: team@b.example (help@a.example)")).toEqual(["team@b.example"]);
      expect(await recipientsOf("Cc: (help@a.example) team@b.example")).toEqual(["team@b.example"]);
      expect(await recipientsOf("To: Team <team@b.example> (help@a.example (old@a.example))")).toEqual(["team@b.example"]);
      expect(await recipientsOf("Bcc: team@b.example (help@a.example)")).toEqual(["team@b.example"]);
    });

    it.skipIf(!hasPhp)("gives the same recipients as before for a plain list and for Name <address> entries", async () => {
      expect(await recipientsOf("To: a@x.example, b@y.example")).toEqual(["a@x.example", "b@y.example"]);
      expect(await recipientsOf("To: Name <a@x.example>")).toEqual(["a@x.example"]);
      expect(await recipientsOf("To: Name <a@x.example>, Other Name <b@y.example>, c@z.example")).toEqual(["a@x.example", "b@y.example", "c@z.example"]);
      expect(await recipientsOf("To: a@x.example\r\nCc: b@y.example\r\nBcc: c@z.example")).toEqual(["a@x.example", "b@y.example", "c@z.example"]);
      // A repeated address is mailed once, and a folded header line is read whole.
      expect(await recipientsOf("To: a@x.example, A <a@x.example>,\r\n b@y.example")).toEqual(["a@x.example", "b@y.example"]);
      // A group is read as before: its members are the recipients, the group name is not.
      expect(await recipientsOf("To: Team: A <a@x.example>, b@y.example;")).toEqual(["a@x.example", "b@y.example"]);
    });

    it.skipIf(!hasPhp)("mails every entry of a list separated by a semicolon, and not a semicolon inside a quoted name", async () => {
      expect(await recipientsOf("To: A <a@x.example>; b@y.example")).toEqual(["a@x.example", "b@y.example"]);
      expect(await recipientsOf("To: a@x.example; b@y.example, c@z.example")).toEqual(["a@x.example", "b@y.example", "c@z.example"]);
      // A semicolon in a quoted string or a comment does not split, and the name still gives no address.
      expect(await recipientsOf('To: "Smith; John" <j@x.example>')).toEqual(["j@x.example"]);
      expect(await recipientsOf("To: j@x.example (Smith; old@x.example)")).toEqual(["j@x.example"]);
    });

    it.skipIf(!hasPhp)("reads an empty group as before: it adds no recipient, and a valid Cc is still mailed", async () => {
      expect(await recipientsOf("To: undisclosed-recipients:;\r\nCc: a@x.example")).toEqual(["a@x.example"]);
    });

    it.skipIf(!hasPhp)("fails with no recipients when a line holds an address only in a name or a comment", async () => {
      for (const header of ['To: "a@x.example"', "To: (a@x.example)", "To: undisclosed-recipients:;"]) {
        const smtp = await fakeSmtp("250 queued");
        const result = await runShim(smtp.port, `${header}\r\nSubject: s\r\n\r\nhello`);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("no recipients");
        expect(smtp.commands).toEqual([]);
      }
    });

    it.skipIf(!hasPhp)("still refuses a CR or LF in an address, and sends none in a command", async () => {
      const smtp = await fakeSmtp("250 queued");
      const result = await runShim(smtp.port, "To: a@x.example\r\nSubject: s\r\n\r\nhello", ["-f", "me@x.example\r\nRCPT TO:<evil@y.example>"]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("invalid address");
      expect(smtp.commands).toEqual([]);
      // A bare CR inside a header line never reaches a command.
      const odd = await fakeSmtp("250 queued");
      await runShim(odd.port, "To: a@x.example\rRCPT TO:<evil@y.example>\r\nSubject: s\r\n\r\nhello");
      expect(odd.commands.filter((c) => c.startsWith("RCPT TO:")).length).toBeGreaterThan(0);
      for (const command of odd.commands) expect(command).not.toMatch(/[\r\n]/);
    });
  });
});
