const PORT = Number(process.env.DEMO_PORT || 3000);
const PROXY_PORT = Number(process.env.ALOE_DEMO_PROXY_PORT || 8402);

let proxyHandle = null;
const proxyStatus = {
  running: false,
  port: PROXY_PORT,
  wallet: null,
  solanaAddress: null,
  balanceUSD: "$0.00",
  mode: "local-proxy",
  error: null,
};

async function startLocalProxy() {
  const indexMod = await import("../dist/index.js");
  const demoWalletKey =
    process.env.BLOCKRUN_WALLET_KEY ||
    "0x0123456789012345678901234567890123456789012345678901234567890123";

  for (const candidatePort of [PROXY_PORT, 18402]) {
    try {
      const healthRes = await fetch(`http://127.0.0.1:${candidatePort}/health`, {
        signal: AbortSignal.timeout(800),
      });
      if (healthRes.ok) {
        const h = await healthRes.json();
        proxyStatus.running = true;
        proxyStatus.port = candidatePort;
        proxyStatus.wallet = h.wallet || null;
        proxyStatus.solanaAddress = h.solana || null;
        return;
      }
    } catch {
      try {
        proxyHandle = await indexMod.startProxy({
          wallet: demoWalletKey,
          port: candidatePort,
          skipBalanceCheck: false,
        });
        proxyStatus.running = true;
        proxyStatus.port = proxyHandle.port;
        proxyStatus.wallet = proxyHandle.walletAddress;
        proxyStatus.solanaAddress = proxyHandle.solanaAddress || null;
        try {
          const bal = await proxyHandle.balanceMonitor.checkBalance();
          proxyStatus.balanceUSD = bal.balanceUSD || "$0.00";
        } catch {
          // non-fatal
        }
        return;
      } catch (err) {
        proxyStatus.error = err instanceof Error ? err.message : String(err);
      }
    }
  }
}

(async () => {
  const { createDemoApp } = await import("./app.mjs");
  const app = createDemoApp({ getProxyStatus: () => proxyStatus });

  const server = app.listen(PORT, () => {
    console.log(`[ALOE Console] Dashboard running at http://localhost:${PORT}`);
    startLocalProxy()
      .then(() => {
        console.log(
          `[ALOE Console] Router loaded | Proxy ${proxyStatus.running ? `online on :${proxyStatus.port}` : "serverless fallback"}`,
        );
      })
      .catch((err) => {
        console.error("[ALOE Console] Proxy startup error:", err);
      });
  });

  async function shutdown() {
    server.close();
    if (proxyHandle) {
      await proxyHandle.close().catch(() => {});
    }
    process.exit(0);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
})();
