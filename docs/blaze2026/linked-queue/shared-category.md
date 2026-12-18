# Chipnet shared-category vaults

New Chipnet vaults use a single CashToken category derived from the transaction ID of the first input, an ordinary wallet output at index zero. Genesis creates one mutable NFT with exactly one fungible unit and one minting root with zero fungible units. Both are locked to their respective covenants. The protocol category is distinct from the staking and reward categories, which can still be the same as each other.

## Authorization and compatibility

Genesis authentication checks the complete output set against the signed transaction and its chain-authenticated inputs. It checks where both NFTs land, their capabilities and commitments, the exact supply, the fully funded reserve, any announcement, creator change, and conservation of reward tokens. The shorter announcement carries the creator and parameters. Discovery derives the protocol category from the first input.

Global requires the authority unit on its mutable input and preserves it on the next state output at the same covenant. Root, Node and AssetGate require that unit when delegating to vault authority. Node and root minting outputs hold zero fungible units. Consensus allows minting NFTs to create other NFTs, including mutable ones, while fungible supply can only originate at category genesis. A zero-unit mutable NFT therefore cannot serve as the vault. [CashTokens consensus specification](https://cashtokens.org/docs/spec/chip/)

Deployed two-category vaults still use their original covenant artifacts and announcement format. Existing configurations identify those vaults with their separate queue category. Shared configurations omit that field. Mainnet retains two-category creation and rejects shared-category genesis authentication. Existing vaults require no funds migration.

## Wallet flow

With one eligible output-zero coin and sufficient funding, the wallet signs the atomic genesis directly. Otherwise a single wallet self-send creates a token-free output zero. The self-send returns any selected fungible token balances to the creator, and the final transaction creates the vault, funds it, and publishes the marker and announcement together.

When genesis can return standard ordinary BCH change, it places it at output zero. The vault and root follow, then the token reserve if applicable, the discovery outputs, and any reward-token change. If ordinary change would be below the 546-satoshi P2PKH threshold, the vault is output zero and any residual BCH is included in the quoted miner fee. No separate transaction is made for future funding. A second creation can use the first creation's ordinary change after normal independent wallet input verification.

The planner quotes both transactions before the first approval. It retains signed bytes, reserves the preparation outputs and continuation funding, and recalculates the child against the actual signed parent. A changed remaining quote needs renewed review. If the parent was submitted but acknowledgement was lost, recovery checks the original transaction and resumes its deterministic child. If a reviewed continuation is no longer fundable, it stops for inspection. Each transaction selects at most 16 ordinary or fungible wallet inputs. Eligibility, sufficient balances and provider agreement still govern execution.

## Measurements

Signed totals include wallet preparation and the public listing. In these fixtures the relay fee was 1 satoshi per byte, so total bytes equal total fees in satoshis. Historical two-category measurements are from the same Chipnet application configuration and isolated relay setup. [Two-category preparation measurements](preparation-results.json)

| Wallet layout | Two-category approvals | Shared approvals | Two-category bytes / sats | Shared bytes / sats |
| --- | ---: | ---: | ---: | ---: |
| Two funded output-zero coins | 1 | 1 | 732 | 560 |
| One eligible coin plus ordinary nonzero output | 2 | 1 | 917 | 560 |
| Only one funded output-zero coin | 3 | 1 | 1,136 | 560 |
| No eligible coin, BCH rewards | 3 | 2 | 1,136 | 745 |
| No eligible coin, token rewards with separate wallet BCH | 3 | 2 | 1,431 | 1,040 |
| Reward-token coin supplies all BCH | 3 | 2 | 1,504 | 1,113 |

In the covenant relay test without a public announcement, empty-queue insertion fell from 3,613 to 3,597 bytes, ordinary insertion from 2,355 to 2,332, head claim from 4,874 to 4,830, and matured withdrawal stayed at 629. Offer insertion still takes one transaction. [Two-category relay measurements](relay-results.json)

## Verification and release limits

- The Chipnet configuration ran through an isolated activated BCHN 29.2.0 node and a separate loopback P2P peer. Ten wallet layouts passed, including repeated creation using real signed vout=0 change, the four BCH/CashToken staking and reward combinations, same-category staking and reward tokens, and token-only funding. The wallet test also covered lost submission acknowledgements, explicit refusal, review after fee-policy changes and independent continuation.
- The shared covenant lifecycle passed 35 locally relayed transactions and 24 explicit rejection checks. It exercised ranking, collateral, concurrent insertions, cancellation, unfundable-head returns, claims, escrow and reserve conservation, and immature and mature withdrawals. VM tests also rejected consensus-valid genesis transactions with invalid fungible supply or placement and rejected zero-unit mutable NFTs as vault authority.
- Discovery fixtures covered provisional publication, confirmed indexing, provider disagreement, source unavailability and checkpoint recovery with the shifted genesis roles. Mainnet discovery fixtures exercised the legacy format.
- A read-only live check reached two Chipnet Electrum providers at the same tip, height 380191. A third provider's WebSocket connection failed during that check. The local browser-only Chipnet route returned HTTP 200.
- These results use isolated regtest consensus, a Chipnet application configuration and synthetic wallet signatures. Public Chipnet broadcast and physical Cashonize approvals remain unverified. Keep shared-category creation disabled on Mainnet until those checks and an independent covenant review are complete.

Run the focused checks from the repository root. The BCHN tests create disposable node datadirs and should run sequentially because they share the loopback relay port.

```sh
npm run typecheck
npm run frontend:build
node scripts/compile-queue.mjs --check
npx tsx --test tests/queue-covenants.test.ts tests/queue-public-index.test.ts
ARENA_NETWORK=regtest QUEUE_PREPARATION_CHIPNET_ONLY=1 QUEUE_PREPARATION_RESULTS=/tmp/queue-preparation.json npx tsx --test tests/queue-preparation.test.ts
ARENA_NETWORK=regtest QUEUE_RELAY_RESULTS=/tmp/queue-relay.json npx tsx --test tests/queue-relay.test.ts
```
