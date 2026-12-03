import { describe, expect, it } from "vitest";
import {
  FORBIDDEN_PUBLIC_DTO_KEYS,
  findForbiddenPublicDtoKeys,
  findPemValues,
  findPlaintextSecretKeys,
  redactAuditDetails,
  redactSensitiveString,
  redactSensitiveValue,
} from "../src/index.js";

// Synthetic, not a real key: the body is a short base64 filler.
const KEY_BLOCK = [
  "-----BEGIN PRIVATE KEY-----",
  "MC4CAQAwBQYDK2VwBCIEIFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAK",
  "-----END PRIVATE KEY-----",
].join("\n");
const CERT_BLOCK = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE",
  "-----END CERTIFICATE-----",
].join("\n");

describe("PEM redaction in strings", () => {
  it("replaces a full private key block and keeps the surrounding text", () => {
    const out = redactSensitiveString(`upload failed for ${KEY_BLOCK} (retry later)`);
    expect(out).toBe("upload failed for [REDACTED_PEM] (retry later)");
    expect(out).not.toContain("FAKE");
  });

  it("replaces RSA, EC and encrypted key block types", () => {
    for (const type of ["RSA PRIVATE KEY", "EC PRIVATE KEY", "ENCRYPTED PRIVATE KEY"]) {
      const block = `-----BEGIN ${type}-----\nQUJDREVGRw==\n-----END ${type}-----`;
      expect(redactSensitiveString(`x ${block} y`)).toBe("x [REDACTED_PEM] y");
    }
  });

  it("replaces any label of letters, digits, dots and spaces, in any case, not only the standard ones", () => {
    for (const type of ["X9.42 DH PRIVATE KEY", "private key", "OPENSSH PRIVATE KEY", "DSA PARAMETERS", "Weird Label 2"]) {
      const block = `-----BEGIN ${type}-----\nQUJDREVGRw==\n-----END ${type}-----`;
      expect(redactSensitiveString(`x ${block} y`), type).toBe("x [REDACTED_PEM] y");
    }
    expect(redactSensitiveString("x -----BEGIN x9.42 dh private key-----\nQUJD")).toBe("x [REDACTED_PEM]");
  });

  it("keeps a label bounded at 64 characters and linear on 2 MB of label-like text", () => {
    const unit = `-----BEGIN ${"A.".repeat(32)}-----\nxx\n-----END ${"A.".repeat(32)}-----\n`;
    expect(redactSensitiveString(unit)).toBe("[REDACTED_PEM]\n");
    const lookalikes = "-----BEGIN A.b c-----BEGIN ".repeat(Math.ceil((2 * 1024 * 1024) / 27));
    const started = performance.now();
    redactSensitiveString(lookalikes);
    redactSensitiveString(`-----BEGIN ${"a".repeat(2 * 1024 * 1024)}`);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("replaces a truncated block up to the end of the string", () => {
    const truncated = `error: -----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIFAKEFAKE`;
    expect(redactSensitiveString(truncated)).toBe("error: [REDACTED_PEM]");
  });

  it("replaces a certificate block and several blocks in one string", () => {
    expect(redactSensitiveString(CERT_BLOCK)).toBe("[REDACTED_PEM]");
    expect(redactSensitiveString(`${CERT_BLOCK}\n${KEY_BLOCK}`)).toBe("[REDACTED_PEM]\n[REDACTED_PEM]");
  });

  it("leaves a string without a PEM block unchanged and keeps the bearer redaction", () => {
    expect(redactSensitiveString("BEGIN is a word, END too")).toBe("BEGIN is a word, END too");
    expect(redactSensitiveString("Bearer abc.def-ghi")).toBe("Bearer [REDACTED]");
  });

  it("reaches nested strings through redactSensitiveValue", () => {
    const value = { error: { message: `bad ${KEY_BLOCK}` }, list: [CERT_BLOCK], count: 2 };
    expect(redactSensitiveValue(value)).toEqual({
      error: { message: "bad [REDACTED_PEM]" },
      list: ["[REDACTED_PEM]"],
      count: 2,
    });
  });
});

describe("S3 secret key names", () => {
  it("treat secretAccessKey (camel and snake case) as forbidden DTO keys", () => {
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("secretAccessKey");
    expect(findForbiddenPublicDtoKeys({ target: { secretAccessKey: "x", secret_access_key: "y", accessKeyId: "ok" } })).toEqual([
      "target.secretAccessKey",
      "target.secret_access_key",
    ]);
  });
});

describe("registry token key names", () => {
  it("treat token and registryAuth (camel and snake case) as forbidden DTO keys, and tokenSet as fine", () => {
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("token");
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("registryAuth");
    const body = { login: { token: "x", registryAuth: { host: "ghcr.io" }, registry_auth: {}, tokenSet: true, host: "ghcr.io" } };
    expect(findForbiddenPublicDtoKeys(body)).toEqual(["login.token", "login.registryAuth", "login.registry_auth"]);
  });

  it("flag a non-empty token as a plaintext secret and redact it", () => {
    expect(findPlaintextSecretKeys({ login: { token: "SENTINEL-REGISTRY-TOKEN", tokenSet: true } })).toEqual(["login.token"]);
    expect(JSON.stringify(redactSensitiveValue({ login: { token: "SENTINEL-REGISTRY-TOKEN", tokenSet: true } }))).not.toContain("SENTINEL");
  });
});

describe("PEM key names", () => {
  it("treat privateKeyPem and keyPem (camel and snake case) as forbidden DTO keys", () => {
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("privateKeyPem");
    expect(FORBIDDEN_PUBLIC_DTO_KEYS).toContain("keyPem");
    const body = { cert: { privateKeyPem: "x", keyPem: "y", private_key_pem: "z", key_pem: "w" }, leafPem: "ok" };
    expect(findForbiddenPublicDtoKeys(body)).toEqual([
      "cert.privateKeyPem",
      "cert.keyPem",
      "cert.private_key_pem",
      "cert.key_pem",
    ]);
  });

  it("flag a non-empty privateKeyPem as a plaintext secret and redact it", () => {
    expect(findPlaintextSecretKeys({ a: { privateKeyPem: KEY_BLOCK } })).toEqual(["a.privateKeyPem"]);
    expect(findPlaintextSecretKeys({ a: { keyPem: "" } })).toEqual([]);
    expect(redactSensitiveValue({ privateKeyPem: KEY_BLOCK, keyPem: "k", leafPem: "kept" })).toEqual({
      privateKeyPem: "[REDACTED]",
      keyPem: "[REDACTED]",
      leafPem: "kept",
    });
  });
});

describe("findPemValues", () => {
  it("returns the paths of the strings that hold a PEM block", () => {
    const payload = {
      ok: "plain",
      cert: CERT_BLOCK,
      nested: { list: ["fine", `see ${KEY_BLOCK}`], deep: { text: "-----BEGIN PRIVATE KEY-----" } },
      n: 1,
      nothing: null,
    };
    expect(findPemValues(payload)).toEqual(["cert", "nested.list[1]", "nested.deep.text"]);
  });

  it("returns [] for values without a PEM block and for non-objects", () => {
    expect(findPemValues({ a: "BEGIN", b: ["x"], c: { d: "---BEGIN" } })).toEqual([]);
    expect(findPemValues("-----BEGIN CERTIFICATE-----")).toEqual([""]);
    expect(findPemValues(null)).toEqual([]);
    expect(findPemValues(42)).toEqual([]);
    expect(findPemValues(undefined)).toEqual([]);
  });

  it("walks cyclic-free arrays at the root", () => {
    expect(findPemValues([CERT_BLOCK, "x"])).toEqual(["[0]"]);
  });
});

describe("redactAuditDetails (#304): passwords inside the text of an old audit row", () => {
  const redact = (text: string): string => (redactAuditDetails({ outputTail: text }) as { outputTail: string }).outputTail;

  it("masks the password of IDENTIFIED BY up to the closing quote and keeps the text around it", () => {
    expect(redact("ALTER USER 'u'@'%' IDENTIFIED BY 'p4ss w0rd' WITH MAX_USER_CONNECTIONS 5;")).toBe(
      "ALTER USER 'u'@'%' IDENTIFIED BY '[REDACTED]' WITH MAX_USER_CONNECTIONS 5;",
    );
    expect(redact('create user x identified by "p4ss"; select 1')).toBe('create user x identified by "[REDACTED]"; select 1');
  });

  it("masks IDENTIFIED WITH <plugin> BY and the hash form IDENTIFIED BY PASSWORD", () => {
    expect(redact("CREATE USER u IDENTIFIED WITH mysql_native_password BY 'sekret' REQUIRE SSL")).toBe(
      "CREATE USER u IDENTIFIED WITH mysql_native_password BY '[REDACTED]' REQUIRE SSL",
    );
    expect(redact("ALTER USER u IDENTIFIED BY PASSWORD '*2470C0C06DEE42FD1618BB99005ADCA2EC9D1E19';")).toBe(
      "ALTER USER u IDENTIFIED BY PASSWORD '[REDACTED]';",
    );
  });

  it("masks PASSWORD('...') and SET PASSWORD ... = '...'", () => {
    expect(redact("SET PASSWORD FOR 'u'@'h' = PASSWORD('sekret'); done")).toBe("SET PASSWORD FOR 'u'@'h' = PASSWORD('[REDACTED]'); done");
    expect(redact("SET PASSWORD FOR 'u'@'h' = 'sekret'; done")).toBe("SET PASSWORD FOR 'u'@'h' = '[REDACTED]'; done");
    expect(redact("set password = 'sekret'")).toBe("set password = '[REDACTED]'");
    expect(redact("UPDATE t SET pw = PASSWORD ( 'sekret' )")).toBe("UPDATE t SET pw = PASSWORD ( '[REDACTED]' )");
  });

  it("masks --password=, -p and MYSQL_PWD= in a command line", () => {
    expect(redact("mysqldump --password=sekret --single-transaction db")).toBe("mysqldump --password=[REDACTED] --single-transaction db");
    expect(redact("mysqldump --password='sek ret' db")).toBe("mysqldump --password='[REDACTED]' db");
    expect(redact("mysql -uroot -psekret db < dump.sql")).toBe("mysql -uroot -p[REDACTED] db < dump.sql");
    expect(redact("mysql -uroot -p'sek ret' db")).toBe("mysql -uroot -p'[REDACTED]' db");
    expect(redact("MYSQL_PWD=sekret mysqldump db")).toBe("MYSQL_PWD=[REDACTED] mysqldump db");
    expect(redact("env MYSQL_PWD='sek ret' mysqldump db")).toBe("env MYSQL_PWD='[REDACTED]' mysqldump db");
  });

  it("does not take -p for a password when it is a flag on its own or part of another option", () => {
    expect(redact("mkdir -p /var/lib/x && ls -p")).toBe("mkdir -p /var/lib/x && ls -p");
    expect(redact("mysqldump --skip-password db")).toBe("mysqldump --skip-password db");
    expect(redact("a-pack and the-p-word")).toBe("a-pack and the-p-word");
  });

  it("masks a command-line password only in the raw output of a failed job, so a word like -print stays as written", () => {
    const text = "run -print, -port 80 and -prod --password=x MYSQL_PWD=y";
    expect(
      redactAuditDetails({ reason: text, message: text, nested: { note: [text] }, step: "ls -print" }),
    ).toEqual({ reason: text, message: text, nested: { note: [text] }, step: "ls -print" });
    expect(redact("mysql -uroot -pS3cr3t")).toBe("mysql -uroot -p[REDACTED]");
    expect(redactAuditDetails({ exitCode: 1, outputTail: "mysql -uroot -pS3cr3t db" })).toEqual({
      exitCode: 1,
      outputTail: "mysql -uroot -p[REDACTED] db",
    });
    // Whatever sits under the raw output key is raw output, whatever its shape.
    expect(redactAuditDetails({ outputTail: { lines: ["mysqldump --password=x", "MYSQL_PWD=y env"] } })).toEqual({
      outputTail: { lines: ["mysqldump --password=[REDACTED]", "MYSQL_PWD=[REDACTED] env"] },
    });
  });

  it("masks the SQL shapes in every string, whatever the key", () => {
    expect(
      redactAuditDetails({
        reason: "ALTER USER u IDENTIFIED BY 'one'",
        message: "SET PASSWORD = 'two'",
        list: ["x PASSWORD('three')"],
      }),
    ).toEqual({
      reason: "ALTER USER u IDENTIFIED BY '[REDACTED]'",
      message: "SET PASSWORD = '[REDACTED]'",
      list: ["x PASSWORD('[REDACTED]')"],
    });
  });

  it("masks a password inside doubled quotes, SQL quoted again inside another string", () => {
    expect(redact("IDENTIFIED BY ''S3cr3t-value''")).toBe("IDENTIFIED BY ''[REDACTED]''");
    expect(redact("ERROR near 'ALTER USER u IDENTIFIED BY ''S3cr3t-value'' REQUIRE SSL' at line 1")).toBe(
      "ERROR near 'ALTER USER u IDENTIFIED BY ''[REDACTED]'' REQUIRE SSL' at line 1",
    );
    expect(redact('IDENTIFIED BY ""S3cr3t value"" x')).toBe('IDENTIFIED BY ""[REDACTED]"" x');
    expect(redact("SET PASSWORD = ''S3cr3t'';")).toBe("SET PASSWORD = ''[REDACTED]'';");
    expect(redact("x PASSWORD(''S3cr3t'')")).toBe("x PASSWORD(''[REDACTED]'')");
    // The closing doubled quote is cut off: to the end of the line, and the next line is kept.
    expect(redact("IDENTIFIED BY ''S3cr3t-va\nnext line")).toBe("IDENTIFIED BY ''[REDACTED]''\nnext line");
  });

  it("keeps an empty password empty, with no run over the rest of the line", () => {
    for (const text of ["IDENTIFIED BY '' REQUIRE SSL", "IDENTIFIED BY ''", "IDENTIFIED BY '';", "x PASSWORD('') y", 'IDENTIFIED BY "" REQUIRE SSL']) {
      expect(redact(text), text).toBe(text);
    }
    expect(redact("IDENTIFIED BY '' REQUIRE SSL; IDENTIFIED BY ''S3cr3t'' x")).toBe(
      "IDENTIFIED BY '' REQUIRE SSL; IDENTIFIED BY ''[REDACTED]'' x",
    );
  });

  it("masks to the end of the line when the quote is cut off, and keeps the next lines", () => {
    expect(redact("error near 'IDENTIFIED BY 'p4ssw")).toBe("error near 'IDENTIFIED BY '[REDACTED]'");
    expect(redact("ERROR 1064: IDENTIFIED BY 'p4ssw\nnext line")).toBe("ERROR 1064: IDENTIFIED BY '[REDACTED]'\nnext line");
    expect(redact("IDENTIFIED BY 'p4ssw\nnext line IDENTIFIED BY 'x'")).toBe(
      "IDENTIFIED BY '[REDACTED]'\nnext line IDENTIFIED BY '[REDACTED]'",
    );
    expect(redact("x PASSWORD('p4ssw")).toBe("x PASSWORD('[REDACTED]'");
  });

  it("does not stop at an escaped or doubled quote inside the password", () => {
    expect(redact("IDENTIFIED BY 'pa\\'ss' REQUIRE SSL")).toBe("IDENTIFIED BY '[REDACTED]' REQUIRE SSL");
    expect(redact("IDENTIFIED BY 'pa''ss' REQUIRE SSL")).toBe("IDENTIFIED BY '[REDACTED]' REQUIRE SSL");
  });

  it("masks every occurrence, in nested objects and arrays, and runs redactSensitiveValue first", () => {
    const details = {
      exitCode: 1,
      step: "create_user",
      ok: false,
      nothing: null,
      outputTail: "a IDENTIFIED BY 'one'; b IDENTIFIED BY 'two'",
      nested: { lines: ["a PASSWORD('three') x", { deep: "SET PASSWORD = 'four'" }], outputTail: ["MYSQL_PWD=five x"] },
      password: "plain",
      note: "Bearer abc.def",
    };
    const before = JSON.stringify(details);

    expect(redactAuditDetails(details)).toEqual({
      exitCode: 1,
      step: "create_user",
      ok: false,
      nothing: null,
      outputTail: "a IDENTIFIED BY '[REDACTED]'; b IDENTIFIED BY '[REDACTED]'",
      nested: { lines: ["a PASSWORD('[REDACTED]') x", { deep: "SET PASSWORD = '[REDACTED]'" }], outputTail: ["MYSQL_PWD=[REDACTED] x"] },
      password: "[REDACTED]",
      note: "Bearer [REDACTED]",
    });
    expect(JSON.stringify(details)).toBe(before);
  });

  it("leaves a row without a password unchanged, and masking twice gives the same result", () => {
    const plain = { outputTail: "Access denied for user 'u'@'%' (using password: YES)", step: "mysqldump -u root db" };
    expect(redactAuditDetails(plain)).toEqual(plain);
    const once = redactAuditDetails({ outputTail: "IDENTIFIED BY 'x' IDENTIFIED BY ''x'' IDENTIFIED BY '' --password=y -pz MYSQL_PWD=w PASSWORD('v')" });
    expect(redactAuditDetails(once)).toEqual(once);
  });

  it("is linear: 1 MiB of look-alike text takes a fraction of a second", () => {
    const MiB = 1024 * 1024;
    const inputs = [
      "IDENTIFIED ".repeat(Math.ceil(MiB / 11)),
      `IDENTIFIED${" ".repeat(MiB)}`,
      `IDENTIFIED WITH ${"a".repeat(MiB)}`,
      "IDENTIFIED BY '".repeat(Math.ceil(MiB / 15)),
      `IDENTIFIED BY '${"\\'".repeat(Math.ceil(MiB / 2))}`,
      `IDENTIFIED BY '${"''".repeat(Math.ceil(MiB / 2))}`,
      "SET PASSWORD ".repeat(Math.ceil(MiB / 13)),
      `SET PASSWORD ${"x".repeat(MiB)}`,
      "PASSWORD(".repeat(Math.ceil(MiB / 9)),
      `PASSWORD(${" ".repeat(MiB)}`,
      "-p".repeat(MiB / 2),
      ` -p${"x".repeat(MiB)}`,
      "--password=".repeat(Math.ceil(MiB / 11)),
      "MYSQL_PWD=".repeat(Math.ceil(MiB / 10)),
      `IDENTIFIED BY ${"'".repeat(MiB)}`,
      `IDENTIFIED BY ''${"x".repeat(MiB)}`,
      "IDENTIFIED BY ''x''".repeat(Math.ceil(MiB / 19)),
      "IDENTIFIED BY ''".repeat(Math.ceil(MiB / 16)),
      "IDENTIFIED BY '' ".repeat(Math.ceil(MiB / 17)),
      `IDENTIFIED BY ''x${"'x".repeat(MiB / 2)}`,
      `IDENTIFIED BY ''${"x\n".repeat(MiB / 2)}`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactAuditDetails({ outputTail: input, list: [input] });
      expect(performance.now() - started, input.slice(0, 24)).toBeLessThan(500);
    }
  });
});
