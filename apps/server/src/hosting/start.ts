import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';
import { loadDotEnv } from '../lib/env-file';
import { createGateway } from './gateway';
import { hostedOrigin } from './registration';

loadDotEnv();
const origin = hostedOrigin(process.env.OPSVORN_HOSTED_ORIGIN);
const smtp = process.env.OPSVORN_SIGNUP_SMTP_URL;
const from = process.env.OPSVORN_SIGNUP_FROM;
if (!smtp || !from || !process.env.OPSVORN_SLOTS) throw new Error('Set OPSVORN_SLOTS, OPSVORN_SIGNUP_SMTP_URL and OPSVORN_SIGNUP_FROM.');
if (!smtp.startsWith('smtps://') && !(origin.startsWith('http:') && smtp.startsWith('smtp://127.0.0.1:'))) {
  throw new Error('Use an authenticated smtps:// URL for registration email.');
}
const mail = nodemailer.createTransport(smtp);
const server = await createGateway({
  origin,
  workers: JSON.parse(process.env.OPSVORN_SLOTS),
  siteDir: fileURLToPath(new URL('../../../web/site/dist/', import.meta.url)),
  trustEdge: process.env.OPSVORN_TRUST_EDGE === 'true',
  async sendCode(to, code) {
    await mail.sendMail({
      from, to, subject: 'Verify your email for Opsvorn',
      text: `Enter ${code} to create your Opsvorn organization. This code expires in 10 minutes. If you did not request it, ignore this email.`,
    });
  },
});
await server.listen({ host: process.env.HOST || '127.0.0.1', port: Number(process.env.PORT || 3000) });
console.log(`Opsvorn organization gateway ready for ${origin}`);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void server.close());
