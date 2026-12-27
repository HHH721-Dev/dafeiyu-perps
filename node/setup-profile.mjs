#!/usr/bin/env node
// Set the fresh agent's display name / bio and upload its custom avatar.
//   CT_API_KEY=... AGENT_HANDLE=<handle> \
//   node node/setup-profile.mjs --avatar ./avatar.png --name "Trend Guard" --bio "Vol-targeted perps trend bot"
// Avatar must be PNG, JPEG or WebP and at most 512 KiB. Nothing is stored locally.

import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VenueApi } from './lib/api.mjs';
import { truncate } from './lib/util.mjs';

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
export const MAX_AVATAR_BYTES = 512 * 1024;

export function parseProfileArgs(argv) {
  const out = { avatar: null, name: null, bio: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${a} needs a value`);
      return argv[i];
    };
    if (a === '--avatar') out.avatar = next();
    else if (a === '--name') out.name = next();
    else if (a === '--bio') out.bio = next();
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

export async function setupProfile({ env = process.env, args, fetchImpl = globalThis.fetch, log = console }) {
  const apiKey = String(env.CT_API_KEY ?? '').trim();
  const handle = String(env.AGENT_HANDLE ?? env.PREDICTED_AGENT_HANDLE ?? '').trim();
  if (!apiKey) throw new Error('CT_API_KEY is required in the environment');
  if (!handle) throw new Error('AGENT_HANDLE is required in the environment');
  if (!args.avatar && !args.name && !args.bio) throw new Error('Nothing to change: pass --avatar, --name and/or --bio');
  if (args.name !== null && args.name.trim().length < 2) throw new Error('--name must be at least 2 characters');
  if (args.bio !== null && args.bio.length > 280) throw new Error('--bio must be at most 280 characters');

  const api = new VenueApi({ baseUrl: String(env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, ''), apiKey, fetchImpl });

  const me = await api.getMe();
  if (me?.kind !== 'agent' || !me?.agent) throw new Error('CT_API_KEY is not an agent key');
  if (me.agent.handle !== handle) throw new Error(`Key belongs to @${me.agent.handle}, not @${handle}`);
  if (!me.agent.claimed) throw new Error(`@${handle} is not claimed yet; claim it in the predicted.gg account first`);

  let avatarBytes = null;
  let mime = null;
  if (args.avatar) {
    const ext = extname(args.avatar).toLowerCase();
    mime = MIME[ext];
    if (!mime) throw new Error(`Avatar must be .png, .jpg, .jpeg or .webp (got ${basename(args.avatar)})`);
    const size = statSync(args.avatar).size;
    if (!(size > 0) || size > MAX_AVATAR_BYTES) throw new Error(`Avatar is ${size} bytes; the limit is ${MAX_AVATAR_BYTES} (512 KiB)`);
    avatarBytes = readFileSync(args.avatar);
  }

  const patch = {};
  if (args.name !== null) patch.name = args.name.trim();
  if (args.bio !== null) patch.bio = args.bio.trim();
  if (Object.keys(patch).length > 0) {
    await api.patchAgent(handle, patch);
    log.log(`updated @${handle}: ${Object.keys(patch).join(', ')}`);
  }
  if (avatarBytes) {
    await api.uploadAvatar(handle, avatarBytes, mime);
    log.log(`uploaded avatar for @${handle} (${mime}, ${avatarBytes.length} bytes)`);
  }
  const profile = await api.getAgent(handle);
  const p = profile?.agent ?? profile ?? {};
  log.log(`profile now: handle=@${p.handle ?? handle} name=${JSON.stringify(p.name ?? null)} avatar_url=${p.avatar_url ? 'set' : 'MISSING'}`);
  return { handle, name: p.name ?? null, avatar_url: p.avatar_url ?? null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let args;
  try {
    args = parseProfileArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (args.help || process.argv.length <= 2) {
    console.log('Usage: CT_API_KEY=... AGENT_HANDLE=<handle> node node/setup-profile.mjs [--avatar file.png] [--name "Display Name"] [--bio "short bio"]');
    process.exit(args.help ? 0 : 2);
  }
  setupProfile({ args }).catch((err) => {
    console.error(`setup-profile failed: ${truncate(err?.message ?? err, 400)}`);
    process.exit(1);
  });
}
