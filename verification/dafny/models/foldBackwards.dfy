// A model of foldBackwards (src/harness/checkpointLog.ts), transcribed by hand:
// LemmaScript cannot extract a generator. It yields a list's elements last to
// first from its stored deltas, newest first, and stops reading once it has
// passed the start of the list.
//
// Theorem: for a log that folds (no missing record), it yields exactly the
// folded list reversed. Stated over the stored values, as the generator
// yields them.

datatype VDelta<V> = VDelta(keep: nat, add: seq<V>)

// The generator's `limit`: unset before the first record.
datatype Limit = Unset | At(n: nat)

function Rev<V>(xs: seq<V>): seq<V>
{
  if |xs| == 0 then [] else Rev(xs[1..]) + [xs[0]]
}

lemma RevAppend<V>(a: seq<V>, b: seq<V>)
  ensures Rev(a + b) == Rev(b) + Rev(a)
{
  if |a| == 0 { assert a + b == b; }
  else { assert (a + b)[1..] == a[1..] + b; RevAppend(a[1..], b); }
}

// The list a log (oldest first) folds to, or nothing when a record is missing.
ghost predicate Folds<V>(log: seq<VDelta<V>>)
{
  |log| == 0 || (Folds(log[..|log|-1]) && log[|log|-1].keep <= |FoldV(log[..|log|-1])|)
}

ghost function FoldV<V>(log: seq<VDelta<V>>): seq<V>
{
  if |log| == 0 then []
  else
    var base := FoldV(log[..|log|-1]);
    var d := log[|log|-1];
    if d.keep <= |base| then base[..d.keep] + d.add else []
}

// The generator, one stored record at a time (`limit` Unset before the first).
// for (i = visible - 1; i >= keep; i--) yield add[i - keep], then the limit
// drops to keep, and it returns at limit 0.
function Backwards<V>(newestFirst: seq<VDelta<V>>, limit: Limit): seq<V>
  decreases |newestFirst|
{
  if |newestFirst| == 0 then []
  else
    var d := newestFirst[0];
    var end := d.keep + |d.add|;
    var visible := if limit.Unset? then end else if end < limit.n then end else limit.n;
    var out := if visible > d.keep then Rev(d.add[..visible - d.keep]) else [];
    var next := if limit.Unset? then d.keep else if limit.n < d.keep then limit.n else d.keep;
    out + (if next == 0 then [] else Backwards(newestFirst[1..], At(next)))
}

function Reversed<V>(xs: seq<V>): seq<V>
{
  seq(|xs|, i requires 0 <= i < |xs| => xs[|xs| - 1 - i])
}

lemma ReversedOfPrefix<V>(log: seq<VDelta<V>>)
  ensures Reversed(log) == (if |log| == 0 then [] else [log[|log|-1]] + Reversed(log[..|log|-1]))
{}

// With a limit m, the generator yields the first m elements, reversed.
lemma BackwardsWithLimit<V>(log: seq<VDelta<V>>, m: nat)
  requires Folds(log) && 0 < m <= |FoldV(log)|
  ensures Backwards(Reversed(log), At(m)) == Rev(FoldV(log)[..m])
  decreases |log|
{
  var n := |log|;
  ReversedOfPrefix(log);
  var prev := log[..n-1];
  var base, d := FoldV(prev), log[n-1];
  var fold := FoldV(log);
  assert fold == base[..d.keep] + d.add;
  var visible := if d.keep + |d.add| < m then d.keep + |d.add| else m;
  assert visible == m;
  var next := if m < d.keep then m else d.keep;
  if m <= d.keep {
    assert fold[..m] == base[..m];
    BackwardsWithLimit(prev, m);
  } else {
    assert fold[..m] == fold[..d.keep] + d.add[..m - d.keep];
    RevAppend(fold[..d.keep], d.add[..m - d.keep]);
    if d.keep > 0 {
      assert fold[..d.keep] == base[..d.keep];
      BackwardsWithLimit(prev, d.keep);
    }
  }
}

// From the newest record with no limit, it yields the whole folded list,
// last to first.
lemma FoldBackwardsIsReversedFold<V>(log: seq<VDelta<V>>)
  requires Folds(log)
  ensures Backwards(Reversed(log), Unset) == Rev(FoldV(log))
{
  if |log| > 0 {
    var n := |log|;
    ReversedOfPrefix(log);
    var prev := log[..n-1];
    var base, d := FoldV(prev), log[n-1];
    var fold := FoldV(log);
    assert fold == base[..d.keep] + d.add;
    assert fold[..d.keep] == base[..d.keep];
    RevAppend(fold[..d.keep], d.add);
    assert fold == fold[..d.keep] + d.add;
    if d.keep > 0 { BackwardsWithLimit(prev, d.keep); }
    assert d.add[..|d.add|] == d.add;
  }
}
