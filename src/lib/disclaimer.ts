// What customers must know before buying (Ramesh, 2026-11-29): GPU rigs, ours or anyone's,
// can't hold a constant speed, so hashrate is never guaranteed. Shown on the buy page, at
// checkout (accepted with a checkbox), on order pages and in order emails.

export const HASHRATE_DISCLAIMER_TITLE = "Hashrate is not guaranteed";

export const HASHRATE_DISCLAIMER = [
  "Mining is done by graphics-card (GPU) rigs, our own or third parties'. No GPU rig runs at a constant speed: it rises and falls with the hardware, temperature, network and pool, and the hashrate a pool shows also swings with share luck.",
  "The hashrate you buy (for example 1 GH/s) is the rigs' rated speed, not a guaranteed constant rate. If a rig stops working completely, we move the rest of your time to another rig; normal ups and downs in speed are not compensated or refunded.",
  "Mining rewards are not guaranteed either, and rented hashrate often earns less than it costs. Spend only what you can afford to lose.",
];

// One line for emails and small print.
export const HASHRATE_DISCLAIMER_SHORT =
  "Hashrate is not guaranteed: GPU rigs never run at a constant speed, so the rate you bought is their rated speed, not a fixed one. A rig that stops completely is replaced; normal speed changes are not compensated.";

export const ACCEPT_DISCLAIMER =
  "I understand that hashrate is not guaranteed: GPU rigs don't run at a constant speed, normal speed changes are not compensated or refunded, and mining rewards are not guaranteed.";
