// A model of CheckpointFolds (src/harness/checkpointLog.ts) and the SQLite
// store that uses it (SqliteCheckpointStore.saveSync, src/harness/checkpoints.ts),
// for one session. Verified together with checkpointLog.dfy, whose Apply,
// Texts and Fold it uses.
//
// The question: does `delta()` always diff against the lists the stored rows
// fold to? It uses its cached lists whenever the cache entry's seq (`at`) equals the
// session's last stored seq, and folds the rows otherwise.

datatype CacheEntry = NoEntry | Entry(at: nat, lists: seq<string>)

// One session: its stored delta rows (row i has seq i+1) and this process's
// cache entry for it.
datatype World = World(rows: seq<ListDelta>, cache: CacheEntry)

// The lists CheckpointFolds.delta diffs a new snapshot against.
ghost function Base(w: World): Folded
{
  if w.cache.Entry? && w.cache.at == |w.rows| then Lists(w.cache.lists)
  else if |w.rows| == 0 then Lists([])
  else Fold(w.rows)
}

// What we want: the base is what the rows fold to.
ghost predicate BaseIsTrue(w: World) { Base(w) == Fold(w.rows) }

// The invariant that makes it so: an entry never runs ahead of the rows, and
// an entry at the last seq holds what the rows fold to.
ghost predicate Inv(w: World)
{
  w.cache.Entry? ==>
    w.cache.at <= |w.rows| &&
    (w.cache.at == |w.rows| ==> Fold(w.rows) == Lists(w.cache.lists))
}

lemma InvGivesTrueBase(w: World)
  requires Inv(w)
  ensures BaseIsTrue(w)
{}

// ---- This process saves a snapshot ------------------------------------
// The base folded (no missing record); diffList gave `d` for `next` against
// it (its proved postcondition, SavedStep). The cache moves to seq+1 before
// the write. If the write succeeds the row is appended; if it fails the
// store calls forget().
ghost function Save(w: World, d: ListDelta, next: seq<string>, written: bool): World
{
  var cache := Entry(|w.rows| + 1, next);
  if written then World(w.rows + [d], cache) else World(w.rows, NoEntry)
}

lemma SaveKeepsInv(w: World, d: ListDelta, next: seq<string>, written: bool)
  requires Inv(w) && Base(w).Lists? && SavedStep(Base(w).list, d, next)
  ensures Inv(Save(w, d, next, written))
  // ...and the log now folds to the snapshot just saved.
  ensures written ==> Fold(Save(w, d, next, written).rows) == Lists(next)
{
  if written {
    var rows := w.rows + [d];
    assert rows[..|rows|-1] == w.rows;
  }
}

// ---- The cache drops an entry (eviction at capacity, or forget()) -----
lemma DropKeepsInv(w: World)
  requires Inv(w)
  ensures Inv(World(w.rows, NoEntry))
{}

// ---- Another process appends a row -------------------------------------
lemma ExternalAppendKeepsInv(w: World, d: ListDelta)
  requires Inv(w)
  ensures Inv(World(w.rows + [d], w.cache))
{}

// ---- Another process rewrites the session's rows -----------------------
// An import that replaces the local log with a remote snapshot
// (SqliteCheckpointStore's import path), or a delete followed by a new
// session under the same id. This process's cache is not told.
//
// The invariant does not survive it, and the base can then be wrong: the
// entry still names a seq the rows have, but the rows say something else.
lemma ExternalRewriteCanBreakBase(u: Unknown)
  ensures var before := World([ListDelta(0, [u])], Entry(1, [text(u)]));
    var after := World([ListDelta(0, [])], before.cache);
    Inv(before) && BaseIsTrue(before) && !BaseIsTrue(after)
{
  var before := World([ListDelta(0, [u])], Entry(1, [text(u)]));
  assert before.rows[..0] == [];
  assert Fold(before.rows) == Lists(Apply([], ListDelta(0, [u])));
  assert Texts([u]) == [text(u)];
  var after := World([ListDelta(0, [])], before.cache);
  assert after.rows[..0] == [];
  assert Fold(after.rows) == Lists(Apply([], ListDelta(0, [])));
  assert Texts([]) == [];
}
