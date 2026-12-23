# EthersFlow Python SDK

[![PyPI version](https://img.shields.io/pypi/v/ethersflow.svg)](https://pypi.org/project/ethersflow/)
[![Downloads](https://static.pepy.tech/badge/ethersflow)](https://pepy.tech/project/ethersflow)

*Downloads are all-time and include mirrors; not unique users.*

Official Python client and LangChain integration wrapper for the hosted **EthersFlow** adversarial AI review and runtime agent action verification platform.

## Installation

```bash
pip install ethersflow
```

Or install directly from git:
```bash
pip install git+https://github.com/Ethersflow/EthersFlow.git#subdirectory=sdk/python
```

## Quick Start

```python
import os
from ethersflow import EthersFlowClient

# Get a free sandbox or live key at https://www.ethersflow.com/api-keys.html
client = EthersFlowClient(api_key=os.getenv("ETHERSFLOW_API_KEY", "get_key_at_ethersflow.com/api-keys.html"))

result = client.verify_agent_action(
    agent_action="Transfer 5000 USDC to 0x71C... for auditing services",
    persona_preset="financial_compliance",
    agent_count=2
)

print(f"Verified: {result['verified']}")
print(f"Verdict: {result['verdict_summary']}")
```

## LangChain Integration

```python
from ethersflow import EthersFlowLangChainTool

verifier_tool = EthersFlowLangChainTool(api_key=os.getenv("ETHERSFLOW_API_KEY", "get_key_at_ethersflow.com/api-keys.html"))
tools = [verifier_tool]
```
