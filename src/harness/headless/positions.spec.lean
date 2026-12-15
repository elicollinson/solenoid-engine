import «positions.types»

-- Facts about the specification function countSame, for the proof of positionOf.

@[grind, simp]
theorem countSame_zero (calls : Array CallSite) :
    Pure.countSame calls 0 = 0 := by
  unfold Pure.countSame
  simp

@[grind, simp]
theorem countSame_step (calls : Array CallSite) (n : Nat) :
    Pure.countSame calls (n + 1) = Pure.countSame calls n + (if calls[n]!.same then 1 else 0) := by
  conv_lhs => unfold Pure.countSame
  simp [LemmaScript.checkedToNat]

@[grind]
theorem countSame_nonneg (calls : Array CallSite) (n : Nat) :
    0 ≤ Pure.countSame calls n := by
  induction n with
  | zero => simp
  | succ n ih => rw [countSame_step]; split <;> omega

@[simp]
theorem natCast_succ_toNat (n : Nat) : ((n : Int) + 1).toNat = n + 1 := by omega
