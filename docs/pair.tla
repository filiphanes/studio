-------------------------------- MODULE pair --------------------------------
(* One output on a pair of video nodes, sent by one node at a time: "1+1 output nodes" in MESH.md, "One at a time: the
   engines choose". A model of the design, not of code: nothing of it is built yet.

   A node is an engine with its hub. It is up while its consumer plays up to the encoder, and then holds the token
   gst/@pair/<group>/<rank>/<zid>; while its sink is open it also holds gst/@pair/<group>/active/<since>/<rank>/<zid>.

   What is assumed:
   - Each token reaches the other node on its own and after any delay, so a node may act on what is no longer so.
   - After a split, or when a hub dies under its engine, the others' tokens go after a while (Zenoh's lease). They come back
     when the link does. The engines keep running, and the destination can still be reached from both.
   - A node that starts first waits for the tokens that exist, as the lighting engine does (ext/dmx/engine/host/lead.c).
   - The show clock orders the times at which nodes take the output. Two of them may be the same.
   Not in the model: durations, the destination (an SRT listener refuses a second caller), the operator's specs.

   To check it (Java, and tla2tools.jar from github.com/tlaplus/tlaplus/releases), in this folder:
     java -cp tla2tools.jar tlc2.TLC -deadlock -metadir /tmp/pair pair
   pair.cfg sets the rule for two senders that see each other (Yield) and how much may go wrong. *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Nodes,      \* the ranks: 1 is the preferred node
  Yield,      \* of two senders that see each other: "none" stops, the worse "rank", or the "newest" (the design)
              \* (of two that took the output at the same time, the worse rank)
  MaxFaults,  \* how many times a node stops or the link is cut
  MaxMoves    \* how many times the operator gives playout.failback

ASSUME Nodes \subseteq Nat \ {0} /\ Yield \in {"none", "rank", "newest"}

VARIABLES
  up,         \* up[n]: n plays up to its encoder and holds its rank token
  since,      \* since[n]: when n took the output (it sends and holds the active token), 0 while it does not send
  ready,      \* ready[n]: n has the tokens that existed when it started
  seesUp,     \* seesUp[n][m]: n knows m's rank token
  seesSince,  \* seesSince[n][m]: m's active token as n knows it, 0 for none
  linked,     \* the nodes reach each other
  clock,      \* the show clock, which moves on when a node takes the output, or not
  faults, moves

vars == <<up, since, ready, seesUp, seesSince, linked, clock, faults, moves>>

Others(n) == Nodes \ {n}
Live      == {n \in Nodes : up[n]}
Senders   == {n \in Nodes : since[n] > 0}

(* What n would know of m if every token had arrived. *)
TrueUp(m)    == linked /\ up[m]
TrueSince(m) == IF linked THEN since[m] ELSE 0

Init ==
  /\ up = [n \in Nodes |-> FALSE]
  /\ since = [n \in Nodes |-> 0]
  /\ ready = [n \in Nodes |-> FALSE]
  /\ seesUp = [n \in Nodes |-> [m \in Nodes |-> FALSE]]
  /\ seesSince = [n \in Nodes |-> [m \in Nodes |-> 0]]
  /\ linked = TRUE
  /\ clock = 0 /\ faults = 0 /\ moves = 0

----------------------------------------------------------------------------
(* What the engines do. *)

(* The tokens that exist are here. *)
GetReady(n) ==
  /\ up[n] /\ ~ready[n]
  /\ ready' = [ready EXCEPT ![n] = TRUE]
  /\ seesUp' = [seesUp EXCEPT ![n] = [m \in Nodes |-> m # n /\ TrueUp(m)]]
  /\ seesSince' = [seesSince EXCEPT ![n] = [m \in Nodes |-> IF m = n THEN 0 ELSE TrueSince(m)]]
  /\ UNCHANGED <<up, since, linked, clock, faults, moves>>

(* "The node holding the lowest live rank sends, unless another node already holds active." *)
Take(n) ==
  /\ up[n] /\ ready[n] /\ since[n] = 0
  /\ \A m \in Others(n) : seesSince[n][m] = 0 /\ (seesUp[n][m] => n < m)
  /\ clock' \in {clock, clock + 1} \ {0}
  /\ since' = [since EXCEPT ![n] = clock']
  /\ UNCHANGED <<up, ready, seesUp, seesSince, linked, faults, moves>>

(* Whether m was on air before sender n, as n knows it. *)
Before(m, n) ==
  /\ seesSince[n][m] > 0
  /\ seesSince[n][m] < since[n] \/ (seesSince[n][m] = since[n] /\ m < n)

(* Whether sender n stops for sender m. *)
StopsFor(n, m) ==
  \/ Yield = "rank" /\ seesSince[n][m] > 0 /\ m < n
  \/ Yield = "newest" /\ Before(m, n)

GiveWay(n) ==
  /\ since[n] > 0
  /\ \E m \in Others(n) : StopsFor(n, m)
  /\ since' = [since EXCEPT ![n] = 0]
  /\ UNCHANGED <<up, ready, seesUp, seesSince, linked, clock, faults, moves>>

(* A token of m comes or goes at n. *)
HearUp(n, m) ==
  /\ ready[n] /\ seesUp[n][m] # TrueUp(m)
  /\ seesUp' = [seesUp EXCEPT ![n][m] = TrueUp(m)]
  /\ UNCHANGED <<up, since, ready, seesSince, linked, clock, faults, moves>>

HearActive(n, m) ==
  /\ ready[n] /\ seesSince[n][m] # TrueSince(m)
  /\ seesSince' = [seesSince EXCEPT ![n][m] = TrueSince(m)]
  /\ UNCHANGED <<up, since, ready, seesUp, linked, clock, faults, moves>>

EngineStep ==
  \/ \E n \in Nodes : GetReady(n) \/ Take(n) \/ GiveWay(n)
  \/ \E n \in Nodes : \E m \in Others(n) : HearUp(n, m) \/ HearActive(n, m)

----------------------------------------------------------------------------
(* What happens to them. *)

Start(n) ==
  /\ ~up[n]
  /\ up' = [up EXCEPT ![n] = TRUE]
  /\ UNCHANGED <<since, ready, seesUp, seesSince, linked, clock, faults, moves>>

(* The consumer fails, or the engine or its machine goes. *)
Stop(n) ==
  /\ up[n] /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ up' = [up EXCEPT ![n] = FALSE]
  /\ since' = [since EXCEPT ![n] = 0]
  /\ ready' = [ready EXCEPT ![n] = FALSE]
  /\ seesUp' = [seesUp EXCEPT ![n] = [m \in Nodes |-> FALSE]]
  /\ seesSince' = [seesSince EXCEPT ![n] = [m \in Nodes |-> 0]]
  /\ UNCHANGED <<linked, clock, moves>>

Cut ==
  /\ linked /\ faults < MaxFaults
  /\ faults' = faults + 1
  /\ linked' = FALSE
  /\ UNCHANGED <<up, since, ready, seesUp, seesSince, clock, moves>>

Heal ==
  /\ ~linked
  /\ linked' = TRUE
  /\ UNCHANGED <<up, since, ready, seesUp, seesSince, clock, faults, moves>>

(* playout.failback: the sender lets go when it knows a better node that is up, which then takes the output. *)
Failback(n) ==
  /\ since[n] > 0 /\ moves < MaxMoves
  /\ \E m \in Others(n) : m < n /\ seesUp[n][m]
  /\ moves' = moves + 1
  /\ since' = [since EXCEPT ![n] = 0]
  /\ UNCHANGED <<up, ready, seesUp, seesSince, linked, clock, faults>>

Next == EngineStep \/ Cut \/ Heal \/ \E n \in Nodes : Start(n) \/ Stop(n) \/ Failback(n)

(* An engine does what it can do, and a token arrives, sooner or later. Nothing promises that a node starts or a link heals. *)
Fairness ==
  /\ \A n \in Nodes : WF_vars(GetReady(n)) /\ WF_vars(Take(n)) /\ WF_vars(GiveWay(n))
  /\ \A n \in Nodes : \A m \in Others(n) : WF_vars(HearUp(n, m)) /\ WF_vars(HearActive(n, m))

Spec == Init /\ [][Next]_vars /\ Fairness

----------------------------------------------------------------------------
(* What must hold. *)

TypeOK ==
  /\ up \in [Nodes -> BOOLEAN] /\ ready \in [Nodes -> BOOLEAN] /\ linked \in BOOLEAN
  /\ since \in [Nodes -> 0..clock]
  /\ seesUp \in [Nodes -> [Nodes -> BOOLEAN]] /\ seesSince \in [Nodes -> [Nodes -> 0..clock]]
  /\ \A n \in Nodes : (ready[n] \/ since[n] > 0) => up[n]

(* Every token has arrived and no engine has anything left to do. *)
Quiet == ~ENABLED EngineStep

(* On a whole network, once things are quiet, one node sends. For a moment two may: a token takes time to arrive. *)
OneSender == (Quiet /\ linked /\ Live # {}) => Cardinality(Senders) = 1

(* In a split every node that is up sends: two senders are better than none. *)
SplitCovered == (Quiet /\ ~linked) => Senders = Live

(* Things do get quiet: a link that stays whole ends with one sender. *)
Settles == <>[]linked => <>[](Live = {} \/ Cardinality(Senders) = 1)

(* After playout.failback, and with nothing going wrong, the preferred node sends. *)
MoveDone == (Quiet /\ moves > 0 /\ faults = 0 /\ Nodes = {1, 2}) => Senders = {1}

(* No failback by itself: a healthy sender stops only for one that was on air before it, or when the operator says so. *)
NoFailback ==
  [][\A n \in Nodes : (since[n] > 0 /\ since'[n] = 0 /\ up'[n] /\ moves' = moves)
        => \E m \in Others(n) : Before(m, n)]_vars
=============================================================================
