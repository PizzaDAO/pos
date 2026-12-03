/**
 * Thin Base (EVM) JSON-RPC provider wrapper (Phase 2).
 *
 * Only constructed when BASE_RPC_URL is configured. Used by the onchain USDC
 * rail's confirmation watcher to check whether a payment transaction has the
 * required number of confirmations. We use raw JSON-RPC over `fetch` so there
 * is no web3 dependency in the bundle; a richer Privy/viem client can replace
 * this wrapper behind the same surface later without touching the rail.
 */
import { getOnchainConfig } from "../env";
import { fetchWithTimeout, UpstreamTimeoutError } from "@/lib/net/timeout";

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const config = getOnchainConfig();
  if (!config) throw new Error("Onchain (Base) RPC is not configured.");
  // Under a timeout (audit P1-7): runs inline in /api/payments and the sweeper.
  const json = await fetchWithTimeout(
    "Base RPC",
    config.rpcUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    async (res) =>
      (await res.json()) as { result?: T; error?: { message: string; code?: number } },
  );
  if (json.error) throw new BaseRpcError(json.error.message, json.error.code);
  return json.result as T;
}

/** Current block height. */
export async function getBlockNumber(): Promise<number> {
  const hex = await rpc<string>("eth_blockNumber", []);
  return Number.parseInt(hex, 16);
}

export interface TxReceipt {
  blockNumber: number | null;
  status: "success" | "reverted" | "pending";
}

/** Fetch a transaction receipt and derive confirmation count. */
export async function getTxConfirmations(txHash: string): Promise<{
  found: boolean;
  confirmations: number;
  status: TxReceipt["status"];
}> {
  const receipt = await rpc<{
    blockNumber: string | null;
    status: string | null;
  } | null>("eth_getTransactionReceipt", [txHash]);

  if (!receipt || receipt.blockNumber === null) {
    return { found: false, confirmations: 0, status: "pending" };
  }
  const txBlock = Number.parseInt(receipt.blockNumber, 16);
  const head = await getBlockNumber();
  const confirmations = Math.max(0, head - txBlock + 1);
  const status = receipt.status === "0x1" ? "success" : "reverted";
  return { found: true, confirmations, status };
}

/** One EVM log from a transaction receipt. */
export interface TxLog {
  address: string;
  topics: string[];
  data: string;
}

/** A JSON-RPC error answer from the Base node (keeps the error code). */
export class BaseRpcError extends Error {
  constructor(
    message: string,
    readonly code: number | undefined,
  ) {
    super(`Base RPC error: ${message}`);
    this.name = "BaseRpcError";
  }
}

/** The node says it does not know the `safe` block tag (vs. any other failure). */
function isUnsupportedTag(err: BaseRpcError): boolean {
  return (
    err.code === -32602 ||
    /unsupported|not supported|invalid block (tag|number)|unknown block/i.test(err.message)
  );
}

/**
 * The chain's `safe` block height (unlikely to reorg). `"unsupported"` only when
 * the node says it does not know the tag (the caller then counts confirmations
 * on latest); any other failure (incl. a timeout or an empty answer) throws, so
 * the tx is simply judged later.
 */
export async function getSafeBlockNumber(): Promise<number | "unsupported"> {
  let block: { number?: string } | null;
  try {
    block = await rpc<{ number?: string } | null>("eth_getBlockByNumber", ["safe", false]);
  } catch (err) {
    if (err instanceof BaseRpcError && isUnsupportedTag(err)) return "unsupported";
    throw err;
  }
  const n = block?.number ? Number.parseInt(block.number, 16) : NaN;
  if (!Number.isFinite(n)) throw new Error("Base RPC returned no safe block.");
  return n;
}

/**
 * A mined transaction receipt with its logs, block, the chain head, the `safe`
 * height and the block time (audit L5: the USDC rail verifies the Transfer log,
 * not just "confirmed"). Null when the tx is unknown or not yet mined;
 * `blockTimestamp` is null when the block could not be read yet.
 */
export async function getMinedReceipt(txHash: string): Promise<{
  status: "success" | "reverted";
  blockNumber: number;
  headBlock: number;
  /** `unsupported`: the node lacks the tag; `unavailable`: it failed this time. */
  safeBlock: number | "unsupported" | "unavailable";
  blockTimestamp: number | null;
  logs: TxLog[];
} | null> {
  const receipt = await rpc<{
    blockNumber: string | null;
    status: string | null;
    logs?: TxLog[];
  } | null>("eth_getTransactionReceipt", [txHash]);
  if (!receipt || receipt.blockNumber === null) return null;
  const blockNumber = Number.parseInt(receipt.blockNumber, 16);
  const [headBlock, safeBlock, block] = await Promise.all([
    getBlockNumber(),
    getSafeBlockNumber().catch((err) => {
      if (err instanceof UpstreamTimeoutError) throw err;
      return "unavailable" as const;
    }),
    rpc<{ timestamp: string } | null>("eth_getBlockByNumber", [
      receipt.blockNumber,
      false,
    ]),
  ]);
  const ts = block?.timestamp ? Number.parseInt(block.timestamp, 16) : NaN;
  return {
    status: receipt.status === "0x1" ? "success" : "reverted",
    blockNumber,
    headBlock,
    safeBlock,
    blockTimestamp: Number.isFinite(ts) && ts > 0 ? ts : null,
    logs: receipt.logs ?? [],
  };
}
