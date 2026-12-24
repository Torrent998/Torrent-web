// @vitest-environment node
import { Address, Keypair, Networks, nativeToScVal, rpc, scValToNative } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Intent } from "@/lib/api/schemas";
import { FreighterWalletAdapter, RpcTxPreparer, type FreighterApi, type TxPreparer } from "@/lib/wallet/freighter";
import { ScValError, toScVal } from "@/lib/wallet/scval";
import { TestWalletAdapter } from "@/lib/wallet/test-wallet";
import { WalletError } from "@/lib/wallet/types";

const kp = Keypair.random();
const CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M";
const PASS = Networks.TESTNET;

type Arg = Intent["descriptor"]["args"][number];

function makeIntent(args: Arg[]): Intent {
  return {
    id: "int_scval",
    schemaVersion: 1,
    requestId: "req_1",
    kind: "FUNDING",
    circleId: "cir_1",
    state: "AWAITING_SIGNATURE",
    descriptor: { contractId: CONTRACT, function: "create_pool", args },
    txHash: null,
    failureReason: null,
    verifiedAtLedger: 1,
    expiresAt: "2030-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("toScVal descriptor argument validation", () => {
  it("encodes valid bytes32, u64, i128 and address values to exact Soroban XDR bytes", () => {
    const hexLower = "0123456789abcdef".repeat(4);
    const hexMixed = "DeadBeefCafeBabe0123456789AbCdEf".repeat(2);

    const b1 = toScVal({ name: "policy_hash", type: "bytes32", value: hexLower });
    expect(b1.toXDR("hex")).toBe(nativeToScVal(Buffer.from(hexLower, "hex"), { type: "bytes" }).toXDR("hex"));
    expect(Buffer.from(scValToNative(b1) as Uint8Array).toString("hex")).toBe(hexLower);

    const b2 = toScVal({ name: "wasm_hash", type: "bytes32", value: hexMixed });
    const b2Bytes = Buffer.from(scValToNative(b2) as Uint8Array);
    expect(b2Bytes).toHaveLength(32);
    expect(b2Bytes.toString("hex")).toBe(hexMixed.toLowerCase());

    for (const u of ["0", "1", "77", "18446744073709551615"]) {
      const sv = toScVal({ name: "pool_id", type: "u64", value: u });
      expect(sv.toXDR("hex")).toBe(nativeToScVal(BigInt(u), { type: "u64" }).toXDR("hex"));
      expect(scValToNative(sv)).toBe(BigInt(u));
    }

    for (const i of [
      "-170141183460469231731687303715884105728",
      "-1",
      "0",
      "25000000",
      "170141183460469231731687303715884105727",
    ]) {
      const sv = toScVal({ name: "amount", type: "i128", value: i });
      expect(sv.toXDR("hex")).toBe(nativeToScVal(BigInt(i), { type: "i128" }).toXDR("hex"));
      expect(scValToNative(sv)).toBe(BigInt(i));
    }

    const addr = toScVal({ name: "owner", type: "address", value: kp.publicKey() });
    expect(addr.toXDR("hex")).toBe(new Address(kp.publicKey()).toScVal().toXDR("hex"));
  });

  it("rejects malformed bytes32 values instead of silently truncating with Buffer.from(..., 'hex')", () => {
    const truncatedByNode = [
      `${"ab".repeat(10)}zz${"cd".repeat(21)}`, // 64 chars with non-hex mid-string (Buffer.from stops at 'zz' -> 10 bytes)
      "a".repeat(63), // odd nibble dropped by Buffer.from -> 31 bytes
      `0x${"aa".repeat(31)}`, // 64 chars with 0x prefix (Buffer.from -> 0 bytes)
      "aa".repeat(31), // 31 bytes (62 hex chars)
      "aa".repeat(33), // 33 bytes (66 hex chars)
      "",
      ` ${"aa".repeat(31)}a`,
      `${"aa".repeat(32)}\n`,
    ];

    for (const bad of truncatedByNode) {
      let caught: unknown;
      try {
        toScVal({ name: "policy_hash", type: "bytes32", value: bad });
      } catch (e) {
        caught = e;
      }
      expect(caught, `expected rejection for bytes32=${JSON.stringify(bad)}`).toBeInstanceOf(ScValError);
      expect(caught).toBeInstanceOf(WalletError);
      expect(caught).toMatchObject({ code: "INVALID", name: "WalletError", argName: "policy_hash", argType: "bytes32" });
    }
  });

  it("rejects negative, out-of-range, or non-integer u64 and i128 values before nativeToScVal", () => {
    const badU64 = [
      "-1",
      "-0",
      "18446744073709551616", // 2^64 (U64_MAX + 1)
      "99999999999999999999999999",
      "",
      "   ",
      "+1",
      "1.5",
      "1e6",
      "0x10",
      "12\n",
      "abc",
    ];
    for (const bad of badU64) {
      expect(() => toScVal({ name: "pool_id", type: "u64", value: bad }), `u64=${JSON.stringify(bad)}`).toThrow(ScValError);
    }

    const badI128 = [
      "-170141183460469231731687303715884105729", // -(2^127) - 1
      "170141183460469231731687303715884105728", // 2^127
      "",
      "-",
      "   ",
      "+25",
      "25.5",
      "1e18",
      "0xff",
      "25\n",
      "NaN",
    ];
    for (const bad of badI128) {
      expect(() => toScVal({ name: "amount", type: "i128", value: bad }), `i128=${JSON.stringify(bad)}`).toThrow(ScValError);
    }
  });
});

describe("signIntent propagates WalletError('INVALID') before any network or signing call", () => {
  afterEach(() => vi.restoreAllMocks());

  const badCases: { label: string; arg: Arg }[] = [
    { label: "non-hex bytes32", arg: { name: "policy_hash", type: "bytes32", value: `${"ab".repeat(12)}zz${"cd".repeat(19)}` } },
    { label: "short bytes32", arg: { name: "policy_hash", type: "bytes32", value: "deadbeef" } },
    { label: "negative u64", arg: { name: "pool_id", type: "u64", value: "-5" } },
    { label: "overflow u64", arg: { name: "pool_id", type: "u64", value: "18446744073709551616" } },
    { label: "overflow i128", arg: { name: "amount", type: "i128", value: "170141183460469231731687303715884105728" } },
    { label: "underflow i128", arg: { name: "amount", type: "i128", value: "-170141183460469231731687303715884105729" } },
    { label: "malformed address", arg: { name: "from", type: "address", value: "NOT_A_STRKEY" } },
  ];

  it("TestWalletAdapter.signIntent rejects malformed args with WalletError code INVALID", async () => {
    const wallet = new TestWalletAdapter(kp);
    for (const { label, arg } of badCases) {
      await expect(wallet.signIntent(makeIntent([arg]), PASS), label).rejects.toMatchObject({
        name: "WalletError",
        code: "INVALID",
      });
    }
  });

  it("FreighterWalletAdapter.signIntent rejects with WalletError INVALID before preparer or signTransaction runs", async () => {
    const signTransaction = vi.fn();
    const prepareSpy = vi.fn();
    const getNetworkSpy = vi.fn().mockResolvedValue({ network: "TESTNET", networkPassphrase: PASS });
    const api: FreighterApi = {
      isConnected: async () => ({ isConnected: true }),
      requestAccess: async () => ({ address: kp.publicKey() }),
      getNetworkDetails: getNetworkSpy,
      signMessage: async () => ({ signedMessage: null, signerAddress: "" }),
      signTransaction,
    };
    const preparer: TxPreparer = { prepare: prepareSpy };
    const wallet = new FreighterWalletAdapter(api, preparer, PASS);
    await wallet.connect();
    getNetworkSpy.mockClear();

    for (const { label, arg } of badCases) {
      await expect(wallet.signIntent(makeIntent([arg]), PASS), label).rejects.toMatchObject({
        name: "WalletError",
        code: "INVALID",
      });
    }
    expect(getNetworkSpy).not.toHaveBeenCalled();
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it("RpcTxPreparer.prepare validates args before calling Soroban RPC getAccount or prepareTransaction", async () => {
    const getAccount = vi.spyOn(rpc.Server.prototype, "getAccount");
    const prepareTx = vi.spyOn(rpc.Server.prototype, "prepareTransaction");
    const preparer = new RpcTxPreparer("https://soroban-testnet.stellar.org");

    for (const { label, arg } of badCases) {
      await expect(preparer.prepare(makeIntent([arg]), kp.publicKey(), PASS), label).rejects.toMatchObject({
        name: "WalletError",
        code: "INVALID",
      });
    }
    expect(getAccount).not.toHaveBeenCalled();
    expect(prepareTx).not.toHaveBeenCalled();
  });
});
