import «positions.def»
import «positions.spec»

set_option velvet.semantics.termination "total"

prove_correct countSame by
  velvet_vcgen [countSame] with finish

prove_correct positionOf by
  velvet_vcgen [positionOf] with (expose_names; try finish)
  all_goals
    try simp only [LemmaScript.checkedToNat_eq, Int.toNat_natCast, natCast_succ_toNat] at *
  all_goals
    try (obtain ⟨rfl, _⟩ := Loop.list_range_next (by simpa using h_prefix))
  all_goals
    try (have _ := Loop.list_range_last (by simpa using h_prefix))
  all_goals
    try (have _ := countSame_step calls _call_idx; have _ := countSame_nonneg calls _call_idx)
  all_goals
    try (cases toolCallId <;> simp_all <;> grind)
  all_goals
    try grind
  -- Left: an identical call with another id, for the invariants that look
  -- back over the calls so far. The loop index steps by one.
  all_goals
    have hn : next = _call_idx + 1 := by
      have h := h_prefix
      rw [LemmaScript.range_toList] at h
      exact (Loop.list_range_next h).1
    subst hn
    cases toolCallId with
    | none => simp at h_toolCallId
    | some v =>
      simp only [Option.get_some] at if_cond_1
      intro hl
      first
        | (refine ⟨(invariant_5 hl).1, fun i hi => ?_⟩
           rcases Nat.lt_succ_iff_lt_or_eq.mp hi with h | rfl
           · exact (invariant_5 hl).2 i h
           · rintro ⟨_, h2⟩
             exact if_cond_1 (beq_iff_eq.mp h2).symm)
        | (intro j hj1 hj2
           rcases Nat.lt_succ_iff_lt_or_eq.mp hj2 with h | rfl
           · exact invariant_9 hl j hj1 h
           · rintro ⟨_, h2⟩
             exact if_cond_1 (beq_iff_eq.mp h2).symm)
