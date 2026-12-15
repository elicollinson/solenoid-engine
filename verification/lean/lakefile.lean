import Lake
open Lake DSL System

-- Lean proofs of the pure kernels, next to their TypeScript in src/.
-- LemmaScript and Velvet 2 are the checkouts scripts/verify-lean.sh makes in
-- .cache/. See VERIFICATION.md.
require LemmaScript from "../../.cache/lemmascript"

package SolenoidEngineProofs

@[default_target]
lean_lib Headless where
  srcDir := "../../src/harness/headless"
  roots := #[`«positions.types», `«positions.spec», `«positions.def», `«positions.proof»]
