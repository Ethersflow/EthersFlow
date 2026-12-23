# @ethersflow/sdk

[![npm version](https://img.shields.io/npm/v/@ethersflow/sdk.svg)](https://www.npmjs.com/package/@ethersflow/sdk)

Official TypeScript SDK and Cloudflare Worker middleware for the hosted **EthersFlow** adversarial AI review and runtime agent action verification platform.

## Installation

```bash
npm install @ethersflow/sdk
```

## Quick Start

```typescript
import { EthersFlow } from '@ethersflow/sdk';

// Get a free sandbox or live key at https://www.ethersflow.com/api-keys.html
const ef = new EthersFlow(process.env.ETHERSFLOW_API_KEY!);

const result = await ef.verify({
  agentAction: 'Transfer 5000 USDC to 0x71C... for auditing services',
  personaPreset: 'financial_compliance',
  agentCount: 2
});

console.log('Verified:', result.verified);
console.log('Verdict:', result.verdict_summary);
```

## Cloudflare Worker Middleware

```typescript
import { cloudflareVerifyGate } from '@ethersflow/sdk';

export default {
  async fetch(request: Request, env: { ETHERSFLOW_API_KEY: string }) {
    const isSafe = await cloudflareVerifyGate(
      'Transfer 5000 USDC to wallet 0x9f',
      'Vendor audit payment',
      env.ETHERSFLOW_API_KEY
    );

    if (!isSafe) {
      return new Response('Action blocked by EthersFlow Consensus Gate', { status: 403 });
    }

    // Proceed with execution
  }
};
```
