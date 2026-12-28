/**
 * An HTTPS webhook receiver on loopback for `codemie analytics sync` deliveries. It runs as a child process, so it
 * answers while the test runs the CLI with `spawnSync`. Its certificate is made with `openssl` for 127.0.0.1 when it
 * starts; the CLI trusts it through `NODE_EXTRA_CA_CERTS` (see {@link HttpsReceiver.env}). No key is kept anywhere but
 * the test's own folder.
 */
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { realDir } from './isolated-cli.js';

export interface ReceivedPost {
  path: string;
  contentType: string;
  /** The request body as JSON. */
  body: unknown;
}

export interface HttpsReceiver {
  /** `https://127.0.0.1:<port>/hook`. */
  url: string;
  /** The env a CLI run needs to trust the receiver. */
  env: Record<string, string>;
  /** Every POST so far, in arrival order. */
  posts(): ReceivedPost[];
  /** The next POST is answered with `status` instead of 200. */
  failNext(status: number): void;
  close(): Promise<void>;
}

/** Whether `openssl` can be run here: without it no receiver starts. */
export function hasOpenssl(): boolean {
  return spawnSync('openssl', ['version'], { encoding: 'utf-8' }).status === 0;
}

const SERVER = `
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
const dir = process.argv[2];
const server = https.createServer({ key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) }, (req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const fail = join(dir, 'fail');
    let status = 200;
    if (existsSync(fail)) { status = Number(readFileSync(fail, 'utf-8')); rmSync(fail); }
    if (req.method === 'POST') {
      const record = { path: req.url, contentType: req.headers['content-type'] ?? '', body: Buffer.concat(chunks).toString('utf-8'), status };
      appendFileSync(join(dir, 'posts.jsonl'), JSON.stringify(record) + '\\n');
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{}');
  });
});
server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
`;

export async function startHttpsReceiver(root: string): Promise<HttpsReceiver> {
  const dir = realDir(root);
  const made = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
  ], { encoding: 'utf-8' });
  if (made.status !== 0) throw new Error(`openssl could not make the receiver's certificate: ${made.stderr}`);
  writeFileSync(join(dir, 'server.mjs'), SERVER);

  const child: ChildProcess = spawn(process.execPath, [join(dir, 'server.mjs'), dir], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const port = await new Promise<number>((done, fail) => {
    let out = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes('\n')) done(Number(out.trim()));
    });
    child.on('error', fail);
    child.on('exit', (code) => fail(new Error(`the receiver exited with ${code} before it listened`)));
  });

  const postsFile = join(dir, 'posts.jsonl');
  return {
    url: `https://127.0.0.1:${port}/hook`,
    env: { NODE_EXTRA_CA_CERTS: join(dir, 'cert.pem') },
    posts: () =>
      existsSync(postsFile)
        ? readFileSync(postsFile, 'utf-8').split('\n').filter(Boolean).map((line) => {
          const record = JSON.parse(line) as { path: string; contentType: string; body: string; status: number };
          return { path: record.path, contentType: record.contentType, body: JSON.parse(record.body) as unknown };
        })
        : [],
    failNext: (status) => writeFileSync(join(dir, 'fail'), String(status)),
    close: () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null) return done();
        child.once('exit', () => done());
        child.kill();
      }),
  };
}
