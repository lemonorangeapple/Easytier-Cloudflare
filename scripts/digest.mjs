// Print the EasyTier network secret digest for NETWORK_SECRET_DIGEST.
// Usage: npm run digest -- <network-name> <network-secret>
import { networkSecretDigest, toHex } from "../src/digest.ts";

const [name, secret] = process.argv.slice(2);
if (name === undefined || secret === undefined) {
  console.error("usage: npm run digest -- <network-name> <network-secret>");
  process.exit(1);
}
console.log(toHex(networkSecretDigest(name, secret)));
