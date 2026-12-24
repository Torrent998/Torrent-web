import { Address, nativeToScVal, type xdr } from "@stellar/stellar-sdk";
import type { Intent } from "@/lib/api/schemas";
import { WalletError } from "./types";

type Arg = Intent["descriptor"]["args"][number];

const UINT_DECIMAL_RE = /^\d+$/;
const INT_DECIMAL_RE = /^-?\d+$/;
const BYTES32_HEX_RE = /^[0-9a-fA-F]{64}$/;

const U64_MAX = (1n << 64n) - 1n;
const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;

/** Typed validation error thrown when an intent descriptor argument is malformed or out of range. */
export class ScValError extends WalletError {
  constructor(
    public readonly argName: string,
    public readonly argType: Arg["type"],
    reason: string,
  ) {
    super("INVALID", `Invalid ${argType} argument "${argName}": ${reason}`);
  }
}

/** Typed descriptor argument -> Soroban value, exactly as the API's signed-transaction check expects. */
export const toScVal = (a: Arg): xdr.ScVal => {
  switch (a.type) {
    case "u64": {
      if (a.value.includes("\n") || !UINT_DECIMAL_RE.test(a.value)) {
        throw new ScValError(a.name, a.type, "expected a non-negative base-10 integer");
      }
      const n = BigInt(a.value);
      if (n < 0n || n > U64_MAX) {
        throw new ScValError(a.name, a.type, "value exceeds unsigned 64-bit integer range");
      }
      return nativeToScVal(n, { type: "u64" });
    }
    case "i128": {
      if (a.value.includes("\n") || !INT_DECIMAL_RE.test(a.value)) {
        throw new ScValError(a.name, a.type, "expected a base-10 integer");
      }
      const n = BigInt(a.value);
      if (n < I128_MIN || n > I128_MAX) {
        throw new ScValError(a.name, a.type, "value is outside signed 128-bit integer range");
      }
      return nativeToScVal(n, { type: "i128" });
    }
    case "address":
      return new Address(a.value).toScVal();
    case "bytes32": {
      if (a.value.length !== 64 || !BYTES32_HEX_RE.test(a.value)) {
        throw new ScValError(a.name, a.type, "expected exactly 64 hexadecimal characters (32 bytes)");
      }
      return nativeToScVal(Buffer.from(a.value, "hex"), { type: "bytes" });
    }
  }
};

/** Validates and encodes all descriptor arguments, normalizing any SDK decode failure to WalletError("INVALID"). */
export const encodeDescriptorArgs = (args: readonly Arg[]): xdr.ScVal[] => {
  try {
    return args.map(toScVal);
  } catch (e) {
    if (e instanceof WalletError) throw e;
    throw new WalletError("INVALID", `Invalid intent descriptor argument: ${e instanceof Error ? e.message : "malformed value"}`, { cause: e });
  }
};
