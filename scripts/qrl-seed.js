// QRL extended seed spelling for the operator scripts. The market maker
// applies the same rule in marketmaker/src/config.ts.

const fs = require("node:fs");

/** A 51-byte QRL extended seed in any spelling @theqrl/web3 1.0.3 parsed. */
const QRL_HEXSEED_SPELLING = /^(?:0[xX])?([0-9a-fA-F]{102})$/;

/**
 * Spell a QRL extended seed the one way @theqrl/web3 since 2.0.0 parses it:
 * with a lowercase 0x prefix. It throws InvalidSeedError on the bare hex and
 * on 0X, both of which 1.0.3 signed with. Surrounding whitespace is dropped and
 * the hex digits keep their case. Any other value comes back unchanged, so
 * web3 refuses it as it did before. The value never enters a message here.
 */
function normalizeQrlHexseed(value) {
  const match = QRL_HEXSEED_SPELLING.exec(String(value).trim());
  return match ? `0x${match[1]}` : value;
}

/**
 * The operator's extended seed, read from a file: `--seed-file <path>` on the
 * command line or QRL_HEXSEED_FILE in the environment. The seed itself never
 * sits in the environment or in a shell history, so QRL_HEXSEED is refused.
 * Naming the file both ways is refused too, so the source is never a guess.
 * The value is never printed.
 */
function readQrlHexseed(argv = process.argv.slice(2), env = process.env) {
  if (env.QRL_HEXSEED) {
    throw new Error(
      "QRL_HEXSEED is no longer read: put the seed in a file only you can read and pass " +
        "--seed-file <path> or QRL_HEXSEED_FILE=<path>"
    );
  }
  const flag = argv.indexOf("--seed-file");
  const fromArg = flag === -1 ? undefined : argv[flag + 1];
  if (flag !== -1 && (!fromArg || fromArg.startsWith("--"))) {
    throw new Error("--seed-file needs a path");
  }
  const fromEnv = env.QRL_HEXSEED_FILE || undefined;
  if (fromArg && fromEnv) {
    throw new Error("name the seed file once, with --seed-file or with QRL_HEXSEED_FILE");
  }
  const file = fromArg ?? fromEnv;
  if (!file) throw new Error("a seed file is required: --seed-file <path> or QRL_HEXSEED_FILE=<path>");
  const seed = normalizeQrlHexseed(fs.readFileSync(file, "utf8").trim());
  if (!QRL_HEXSEED_SPELLING.test(seed)) {
    throw new Error("the seed file does not hold a 51-byte QRL extended seed");
  }
  return seed;
}

/** Arguments with `--seed-file <path>` taken out, for scripts that also read
 *  positional arguments. */
function withoutSeedFileArgs(argv = process.argv.slice(2)) {
  const flag = argv.indexOf("--seed-file");
  return flag === -1 ? argv : [...argv.slice(0, flag), ...argv.slice(flag + 2)];
}

module.exports = { normalizeQrlHexseed, readQrlHexseed, withoutSeedFileArgs };
