// What customers must know before buying (Ramesh, 2026-11-29): rigs, ours or anyone's,
// can't hold a constant speed, so hashrate is never guaranteed. Shown on the buy page, at
// checkout (accepted with a checkbox), on order pages and in order emails.
//
// The wording names the kind of hardware that mines the coin: GPU rigs for KawPOW and the
// like, ASIC machines for Bitcoin and other ASIC coins, CPU servers for RandomX.

type RigKind = { one: string; many: string; long: string };

const GPU: RigKind = { one: "GPU rig", many: "GPU rigs", long: "graphics-card (GPU) rigs" };
const ASIC: RigKind = { one: "ASIC machine", many: "ASIC machines", long: "ASIC mining machines" };
const CPU: RigKind = { one: "CPU server", many: "CPU servers", long: "CPU mining servers" };
const ANY: RigKind = { one: "mining rig", many: "mining rigs", long: "mining rigs" };

const BY_ALGO: Record<string, RigKind> = {
  kawpow: GPU,
  etchash: GPU,
  ethash: GPU,
  autolykosv2: GPU,
  sha256: ASIC,
  scrypt: ASIC,
  kheavyhash: ASIC,
  equihash: ASIC,
  x11: ASIC,
  randomx: CPU,
};

export function rigKind(algo?: string | null): RigKind {
  return (algo && BY_ALGO[algo.toLowerCase()]) || ANY;
}

export const HASHRATE_DISCLAIMER_TITLE = "Hashrate is not guaranteed";

export function hashrateDisclaimer(algo?: string | null): string[] {
  const k = rigKind(algo);
  return [
    `Mining is done by ${k.long}, our own or third parties'. No ${k.one} runs at a constant speed: it rises and falls with the hardware, temperature, network and pool, and the hashrate a pool shows also swings with share luck.`,
    "The hashrate you buy is the rigs' rated speed, not a guaranteed constant rate. If a rig stops working completely, we move the rest of your time to another rig; normal ups and downs in speed are not compensated or refunded.",
    "Mining rewards are not guaranteed either, and rented hashrate often earns less than it costs. Spend only what you can afford to lose.",
  ];
}

// One line for emails and small print.
export function hashrateDisclaimerShort(algo?: string | null): string {
  const k = rigKind(algo);
  return `Hashrate is not guaranteed: ${k.many} never run at a constant speed, so the rate you bought is their rated speed, not a fixed one. A rig that stops completely is replaced; normal speed changes are not compensated.`;
}

export function acceptDisclaimer(algo?: string | null): string {
  const k = rigKind(algo);
  return `I understand that hashrate is not guaranteed: ${k.many} don't run at a constant speed, normal speed changes are not compensated or refunded, and mining rewards are not guaranteed.`;
}
