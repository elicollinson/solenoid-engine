// MODEL of the headless run lifecycle: src/harness/headless/queue.ts.
//
// Hand-transcribed, not generated: queue.ts is async and talks to a store,
// which LemmaScript cannot take. Its link to the code is by reading, and,
// for the transition table, by tests/helpers/headless.ts, which fails any
// queue test whose store sees a state change the table below does not allow.
//
// Part 1 is the table of state changes. Part 2 is the protocol by which a
// sleeping parent is woken once its children have all come to rest, run as
// two processes (the worker, and a command-only process a person talks to)
// whose store operations interleave in any order, with crashes.

// ---------------------------------------------------------------------------
// Part 1: the transition table
// ---------------------------------------------------------------------------

datatype RunState = Queued | Running | Sleeping | Paused | Stopped | Done | Failed | Cancelled | Dead
datatype Role = Parent | Child

predicate Terminal(s: RunState) { s in {Done, Failed, Cancelled, Dead} }
// LIVE_STATES: a child in one of these may still do work.
predicate Live(s: RunState) { s in {Queued, Running, Paused, Stopped} }
// OPEN_STATES in queue.ts: every state a run can still leave.
predicate Open(s: RunState) { s in {Queued, Running, Sleeping, Paused, Stopped} }

// Every change of state the queue makes, by role. Each line names the
// move() in queue.ts (or the store's claim) that makes it; a move's `from`
// list is the set of states its compare-and-set accepts.
predicate Step(role: Role, from: RunState, to: RunState)
{
  // store.claim
  (from == Queued && to == Running)
  // settle: cancelled, suspended, paused, provider failure, done
  || (from == Running && to in {Cancelled, Stopped, Paused, Queued, Done})
  // settle, parent: stopRun (a failed or step-capped turn); turn_ended: sleep, wake, done
  || (role == Parent && from == Running && to in {Stopped, Sleeping, Queued, Done})
  // settle, child: failChild (running), and from recover
  || (role == Child && from in {Running, Paused, Queued, Stopped} && to in {Failed, Dead})
  // wake, from childRested
  || (role == Parent && from == Sleeping && to == Queued)
  // cancelOne
  || (Open(from) && to == Cancelled)
  // continueRun: the parent and its held children
  || (from == Stopped && to == Queued)
  // answerOne: allowed (or a parent told no), and a child refused
  || (from == Paused && to == Queued)
  || (role == Child && from == Paused && to == Failed)
  // recover
  || (from == Running && to == Queued)
}

// A run that has come to rest never moves again.
lemma TerminalIsFinal(role: Role, from: RunState, to: RunState)
  requires Terminal(from)
  ensures !Step(role, from, to)
{}

// Only a parent sleeps, and a sleeping parent can only be woken or cancelled.
lemma SleepingOnlyWakes(role: Role, from: RunState, to: RunState)
  requires Step(role, from, to)
  ensures to == Sleeping ==> role == Parent && from == Running
  ensures from == Sleeping ==> to in {Queued, Cancelled}
{}

// A parent never fails or dies: a failed turn stops it, to be continued.
lemma ParentNeverFails(from: RunState, to: RunState)
  requires Step(Parent, from, to)
  ensures to !in {Failed, Dead}
{}

// A child that has come to rest is never live again (no wake-up is undone).
lemma RestIsForever(role: Role, from: RunState, to: RunState)
  requires !Live(from) && from != Sleeping && Step(role, from, to)
  ensures false
{}

// failChild: attempts and the dead line (DEFAULT_MAX_ATTEMPTS, maxAttempts).
function Attempts(attempts: nat, counted: bool): nat { attempts + (if counted then 1 else 0) }
predicate IsDead(attempts: nat, counted: bool, max: nat) { counted && Attempts(attempts, counted) >= max }

lemma DeadOnlyAtTheLimit(attempts: nat, counted: bool, max: nat)
  ensures IsDead(attempts, counted, max) ==> Attempts(attempts, counted) >= max
  ensures !counted ==> !IsDead(attempts, counted, max) && Attempts(attempts, counted) == attempts
  ensures counted && attempts + 1 < max ==> !IsDead(attempts, counted, max)
{}

// ---------------------------------------------------------------------------
// Part 2: waking a sleeping parent
// ---------------------------------------------------------------------------
//
// One parent and its children, as the store holds them. A child is live or
// at rest (Part 1: never live again once at rest). Each store operation is
// one atomic step; steps of the two processes interleave freely. That is
// more interleavings than the code allows (within a process, state changes
// run one at a time through `exclusive`), so what holds here holds there.

datatype Proc = Worker | Command
datatype CState = CLive | CRest

// childRested(rootId), part way through:
//   AskParent: about to read the parent       (store.get)
//   List:      read it asleep; about to list the children (store.list)
//   Wake:      saw none live; about to move it from sleeping to queued
datatype NStep = AskParent | List | Wake
datatype Notifier = N(proc: Proc, at: NStep)

// settle's turn_ended, part way through: Listed means it listed the
// children, saw one live, and is about to move the parent to sleeping.
datatype TurnEnd = NotEnding | Listed

datatype S = S(
  parent: RunState,
  children: seq<CState>,
  pending: seq<Notifier>,
  turnEnd: TurnEnd,
  // The worker stopped and has not yet run recover().
  needRecover: bool
)

predicate NoLive(s: S) { forall i :: 0 <= i < |s.children| ==> s.children[i] == CRest }

datatype Action =
  | Claim                          // the parent is claimed: queued -> running
  | Insert                         // subagents_queue, during the parent's turn
  | ChildRests(i: nat, p: Proc)    // done, failed, dead, cancelled or refused; then childRested
  | Ask(k: nat) | ListKids(k: nat) | DoWake(k: nat)   // a step of pending[k]
  | TurnEnds(wakeNow: bool)        // turn_ended lists the children
  | Sleep                          // ...and, having seen one live, moves the parent to sleeping
  | ParentRests(to: RunState)      // the turn ended another way, or a person acted
  | Crash(p: Proc)                 // a process stops; what it had in hand is lost
  | Recover                        // the worker's recover(), before its loop starts
  | Sweep                          // the worker's tick: wakeSleepers(), childRested for a sleeping parent

function Remove(xs: seq<Notifier>, k: nat): seq<Notifier>
  requires k < |xs|
{ xs[..k] + xs[k+1..] }

function Put(xs: seq<Notifier>, k: nat, n: Notifier): seq<Notifier>
  requires k < |xs|
{ xs[k := n] }

predicate Enabled(s: S, a: Action)
{
  match a
  // The worker does nothing between a crash and its recover().
  case Claim => s.parent == Queued && !s.needRecover
  case Insert => s.parent == Running && s.turnEnd == NotEnding && !s.needRecover
  case ChildRests(i, p) => i < |s.children| && s.children[i] == CLive && (p == Worker ==> !s.needRecover)
  case Ask(k) => k < |s.pending| && s.pending[k].at == AskParent
  case ListKids(k) => k < |s.pending| && s.pending[k].at == List
  case DoWake(k) => k < |s.pending| && s.pending[k].at == Wake
  case TurnEnds(_) => s.parent == Running && s.turnEnd == NotEnding && !s.needRecover
  case Sleep => s.turnEnd == Listed && !s.needRecover
  case ParentRests(to) =>
    // pause, stop, provider failure (running -> ...), a person's answer or
    // Continue (paused/stopped -> queued), or a cancel from any open state.
    (s.parent == Running && s.turnEnd == NotEnding && !s.needRecover && to in {Paused, Stopped, Queued})
    || (s.parent in {Paused, Stopped} && to == Queued)
    || (Open(s.parent) && to == Cancelled)
  case Crash(_) => true
  case Recover => s.needRecover
  case Sweep => s.parent == Sleeping && !s.needRecover
}

function Do(s: S, a: Action): S
  requires Enabled(s, a)
{
  match a
  case Claim => s.(parent := Running, turnEnd := NotEnding)
  case Insert => s.(children := s.children + [CLive])
  case ChildRests(i, p) => s.(children := s.children[i := CRest], pending := s.pending + [N(p, AskParent)])
  case Ask(k) =>
    // `if (!parent || parent.state !== 'sleeping') return;`
    if s.parent == Sleeping then s.(pending := Put(s.pending, k, N(s.pending[k].proc, List)))
    else s.(pending := Remove(s.pending, k))
  case ListKids(k) =>
    // `if (children.some(live)) return;`
    if NoLive(s) then s.(pending := Put(s.pending, k, N(s.pending[k].proc, Wake)))
    else s.(pending := Remove(s.pending, k))
  case DoWake(k) =>
    // move(parent, [parent.state], ...): it read the parent asleep, so from = [sleeping].
    s.(parent := if s.parent == Sleeping then Queued else s.parent, pending := Remove(s.pending, k))
  case TurnEnds(wakeNow) =>
    if NoLive(s) then
      // No child live: wake (one unreported) or done, either way from running.
      s.(parent := if wakeNow then Queued else Done)
    else s.(turnEnd := Listed)
  case Sleep =>
    // move(run, ['running'], sleeping), then `await this.childRested(run.id)`.
    if s.parent == Running then s.(parent := Sleeping, turnEnd := NotEnding, pending := s.pending + [N(Worker, AskParent)])
    else s.(turnEnd := NotEnding)
  case ParentRests(to) => s.(parent := to, turnEnd := if to == Cancelled then s.turnEnd else NotEnding)
  case Crash(p) =>
    var kept := Keep(s.pending, if p == Worker then Command else Worker);
    if p == Worker then s.(pending := kept, turnEnd := NotEnding, needRecover := true)
    else s.(pending := kept)
  case Recover =>
    // Runs left `running` go back in the queue; then childRested for every sleeping parent.
    var parent := if s.parent == Running then Queued else s.parent;
    s.(parent := parent, needRecover := false,
       pending := if parent == Sleeping then s.pending + [N(Worker, AskParent)] else s.pending)
  case Sweep => s.(pending := s.pending + [N(Worker, AskParent)])
}

function Keep(xs: seq<Notifier>, p: Proc): seq<Notifier>
  ensures forall n :: n in Keep(xs, p) <==> n in xs && n.proc == p
{
  if |xs| == 0 then [] else (if xs[0].proc == p then [xs[0]] else []) + Keep(xs[1..], p)
}

// ----- No lost wake-up -----
//
// A parent asleep with no child live always has a wake-up on its way: a
// pending childRested, or the worker's recover(). Proved for every step
// but a crash of the command process (below).

predicate Init(s: S) { s.parent == Queued && s.children == [] && s.pending == [] && s.turnEnd == NotEnding && !s.needRecover }

predicate WakeOnItsWay(s: S)
{
  s.parent == Sleeping && NoLive(s) ==> |s.pending| > 0 || s.needRecover
}

predicate Inv(s: S)
{
  WakeOnItsWay(s)
  // The turn's own listing saw a live child only while the parent runs.
  && (s.turnEnd == Listed ==> s.parent in {Running, Cancelled})
  // A stopped worker has no turn half-ended.
  && (s.needRecover ==> s.turnEnd == NotEnding)
}

lemma InitInv(s: S)
  requires Init(s)
  ensures Inv(s)
{}

lemma InvStep(s: S, a: Action)
  requires Inv(s) && Enabled(s, a) && a != Crash(Command)
  ensures Inv(Do(s, a))
{
  var t := Do(s, a);
  match a
  case ChildRests(i, p) =>
  case Crash(p) =>
    assert t.needRecover;
  case Ask(k) =>
  case ListKids(k) =>
  case DoWake(k) =>
  case Claim =>
  case Insert =>
  case TurnEnds(w) =>
  case Sleep =>
  case ParentRests(to) =>
  case Recover =>
  case Sweep =>
}

// While the parent sleeps with no child live, nothing undoes that but its
// waking (or a cancel), so a pending childRested goes through to the end:
// none of its three steps drops it.
lemma AsleepWithNoneLiveIsStable(s: S, a: Action)
  requires Enabled(s, a) && s.parent == Sleeping && NoLive(s)
  ensures var t := Do(s, a);
    (t.parent == Sleeping && NoLive(t)) || t.parent in {Queued, Cancelled}
{
  var t := Do(s, a);
  if a.ChildRests? { assert false; }
  if a.Insert? { assert false; }
}

lemma PendingWakeGoesThrough(s: S, k: nat)
  requires k < |s.pending| && s.parent == Sleeping && NoLive(s)
  ensures s.pending[k].at == AskParent ==> Do(s, Ask(k)).pending[k] == N(s.pending[k].proc, List)
  ensures s.pending[k].at == List ==> Do(s, ListKids(k)).pending[k] == N(s.pending[k].proc, Wake)
  ensures s.pending[k].at == Wake ==> Do(s, DoWake(k)).parent == Queued
{}

// ----- What the proof does not cover -----

// Without the worker's sweep, a crash of the command process between
// resting a child and its childRested loses the only wake-up (recover()
// runs only when the worker starts): the invariant above does not survive it.
lemma CommandCrashCanLoseThePendingWake()
  ensures var s := S(Sleeping, [CRest], [N(Command, AskParent)], NotEnding, false);
    Inv(s) && Enabled(s, Crash(Command)) && !Inv(Do(s, Crash(Command)))
{}

// The sweep each tick closes that: whatever was lost, while the worker is
// up a parent asleep with no child live is woken by its next tick.
lemma TickWakesASleeper(s: S)
  requires s.parent == Sleeping && NoLive(s) && !s.needRecover
  ensures
    var t0 := Do(s, Sweep);
    var k := |t0.pending| - 1;
    var t1 := Do(t0, Ask(k));
    var t2 := Do(t1, ListKids(k));
    Do(t2, DoWake(k)).parent == Queued
{
  var t0 := Do(s, Sweep);
  var k := |t0.pending| - 1;
  var t1 := Do(t0, Ask(k));
  assert t1.pending[k] == N(Worker, List);
  var t2 := Do(t1, ListKids(k));
  assert NoLive(t1);
  assert t2.pending[k] == N(Worker, Wake);
}

// The wake's compare-and-set looks at the state alone. A childRested that
// listed the children, then waited (reportBatches) while another woke the
// parent, which ran, queued a new child and slept again, still finds it
// `sleeping`, and wakes it with that child live. (Finding in VERIFICATION.md.)
lemma StaleWakeCanWakeTooEarly()
  ensures
    var s0 := S(Sleeping, [CRest], [N(Command, AskParent), N(Worker, AskParent)], NotEnding, false);
    var s1 := Do(s0, Ask(0));        // command: parent asleep
    var s2 := Do(s1, ListKids(0));   // command: no child live; now building the report
    assert NoLive(s1);
    var s3 := Do(s2, Ask(1));        // worker: parent asleep
    var s4 := Do(s3, ListKids(1));   // worker: no child live
    assert NoLive(s3);
    var s5 := Do(s4, DoWake(1));     // worker wakes it
    var s6 := Do(s5, Claim);         // ...it runs
    var s7 := Do(s6, Insert);        // ...queues another child
    assert s7.children[1] == CLive;
    var s8 := Do(s7, TurnEnds(false));
    var s9 := Do(s8, Sleep);         // ...and sleeps on it
    var s10 := Do(s9, DoWake(0));    // command: its wake still goes through
    s9.parent == Sleeping && !NoLive(s9) && s10.parent == Queued && !NoLive(s10)
{
  var s0 := S(Sleeping, [CRest], [N(Command, AskParent), N(Worker, AskParent)], NotEnding, false);
  var s1 := Do(s0, Ask(0));
  var s2 := Do(s1, ListKids(0));
  assert NoLive(s1);
  var s3 := Do(s2, Ask(1));
  var s4 := Do(s3, ListKids(1));
  assert NoLive(s3);
  var s5 := Do(s4, DoWake(1));
  var s6 := Do(s5, Claim);
  var s7 := Do(s6, Insert);
  assert !NoLive(s7) by { assert s7.children[1] == CLive; }
  var s8 := Do(s7, TurnEnds(false));
  var s9 := Do(s8, Sleep);
  assert s9.children == s7.children;
}
