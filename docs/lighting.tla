------------------------------ MODULE lighting ------------------------------
(* Which lighting engine runs, and whose show stays: "Controller leadership" in MESH.md, as it is built in
   ext/dmx/engine/host/lead.c and main.c (still_ours, stand_by, hub_watch, compare_stored).

   Two machines, each with a hub and an engine. An engine outlives its hub. The show is one value here: the set of
   changes made to it, and the time of its last write; a storage keeps the newest write it gets.

   What is assumed:
   - A token reaches an engine after any delay, each on its own. An engine whose link comes back has the tokens its hub
     knows (they arrive before its own one does), and a hub that starts finds the other one before its engines are back.
   - An engine that starts over is started again by its hub, as a standby.
   - Changes are taken only by an engine that runs and has its hub, and made only while nothing else goes on (Quiet).
   Not in the model: durations, single keys, what a hub that crashes had not saved yet.

   To check it: as pair.tla says, with lighting for pair. *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Over,        \* an engine whose link was gone starts over from the storages when it knew of "rivals" before, or also when
               \* it has "seen" another one run, or also when the storages hold a newer write: "stored" (the code)
  Again,       \* an engine that writes its show again stamps it "new", or with the time it "had" (the code)
  MaxFaults,   \* how many times a hub crashes, a machine is switched off, or the network is cut
  MaxCuts,     \* how many of these may be cuts
  MaxChanges

Nodes    == {1, 2}      \* the ranks
Other(n) == 3 - n

VARIABLES
  hub,      \* hub[n]: n's hub is up
  mesh,     \* the network between the hubs is whole
  eng,      \* eng[n]: "off", "stand" (by) or "run"
  conn,     \* conn[n]: n's engine has a session with its hub, so its tokens are there
  link,     \* link[n]: n's engine knows its own token: what it knows of the other one counts
  seesLead, seesRun,          \* the other engine's tokens as n knows them
  rivals, dropped, ran, news, \* main.c's g_rivals, whether lead_t's drops, ran and news have grown since it looked
  show, store,                \* the show in n's engine and in n's storage: [at, has]
  clock, last, faults, cuts

vars == <<hub, mesh, eng, conn, link, seesLead, seesRun, rivals, dropped, ran, news, show, store, clock, last, faults, cuts>>
know == <<rivals, dropped, ran>>

Set(f, n, v) == [f EXCEPT ![n] = v]
Empty        == [at |-> 0, has |-> {}]
Newer(a, b)  == IF a.at >= b.at THEN a ELSE b

Met          == mesh /\ hub[1] /\ hub[2]                       \* the hubs are linked
Reach(n)     == {m \in Nodes : hub[m] /\ (m = n \/ Met)}       \* the storages n's engine writes to
TrueLead(n)  == Met /\ conn[Other(n)] /\ eng[Other(n)] # "off"
TrueRun(n)   == Met /\ conn[Other(n)] /\ eng[Other(n)] = "run"
Leads(n)     == link[n] /\ (seesLead[n] => n < Other(n))
Sends(n)     == eng[n] = "run" /\ ~(rivals[n] /\ ~link[n])
Senders      == {n \in Nodes : Sends(n)}

Init ==
  /\ hub = [n \in Nodes |-> FALSE] /\ mesh = TRUE
  /\ eng = [n \in Nodes |-> "off"]
  /\ conn = [n \in Nodes |-> FALSE] /\ link = conn /\ seesLead = conn /\ seesRun = conn
  /\ rivals = conn /\ dropped = conn /\ ran = conn /\ news = conn
  /\ show = [n \in Nodes |-> Empty] /\ store = show
  /\ clock = 0 /\ last = 0 /\ faults = 0 /\ cuts = 0

----------------------------------------------------------------------------
(* The engines. *)

(* The link is up, and n's own token is back: it has the others' too. *)
Link(n) ==
  /\ eng[n] # "off" /\ hub[n] /\ ~link[n]
  /\ conn' = Set(conn, n, TRUE) /\ link' = Set(link, n, TRUE)
  /\ seesLead' = Set(seesLead, n, TrueLead(n)) /\ seesRun' = Set(seesRun, n, TrueRun(n))
  /\ ran' = Set(ran, n, ran[n] \/ TrueRun(n)) /\ news' = Set(news, n, TRUE)
  /\ UNCHANGED <<hub, mesh, eng, rivals, dropped, show, store, clock, last, faults, cuts>>

(* It notices that the link is gone. *)
Lose(n) ==
  /\ link[n] /\ ~conn[n]
  /\ link' = Set(link, n, FALSE) /\ seesLead' = Set(seesLead, n, FALSE) /\ seesRun' = Set(seesRun, n, FALSE)
  /\ dropped' = Set(dropped, n, TRUE)
  /\ UNCHANGED <<hub, mesh, eng, conn, rivals, ran, news, show, store, clock, last, faults, cuts>>

HearLead(n) ==
  /\ link[n] /\ conn[n] /\ seesLead[n] # TrueLead(n)
  /\ seesLead' = Set(seesLead, n, TrueLead(n))
  /\ UNCHANGED <<hub, mesh, eng, conn, link, seesRun, know, news, show, store, clock, last, faults, cuts>>

HearRun(n) ==
  /\ link[n] /\ conn[n] /\ seesRun[n] # TrueRun(n)
  /\ seesRun' = Set(seesRun, n, TrueRun(n))
  /\ ran' = Set(ran, n, ran[n] \/ TrueRun(n)) /\ news' = Set(news, n, news[n] \/ ~TrueRun(n))
  /\ UNCHANGED <<hub, mesh, eng, conn, link, seesLead, rivals, dropped, show, store, clock, last, faults, cuts>>

Take(n) ==
  /\ eng[n] = "stand" /\ Leads(n) /\ conn[n] /\ ~seesRun[n]
  /\ eng' = Set(eng, n, "run") /\ show' = Set(show, n, store[n])
  /\ rivals' = Set(rivals, n, seesLead[n]) /\ dropped' = Set(dropped, n, FALSE)
  /\ ran' = Set(ran, n, FALSE) /\ news' = Set(news, n, FALSE)
  /\ UNCHANGED <<hub, mesh, conn, link, seesLead, seesRun, store, clock, last, faults, cuts>>

MustStartOver(n) ==
  /\ link[n] /\ conn[n]
  /\ CASE Over = "rivals" -> dropped[n] /\ rivals[n]
       [] Over = "seen"   -> dropped[n] /\ (rivals[n] \/ ran[n])
       [] Over = "stored" -> (dropped[n] /\ (rivals[n] \/ ran[n])) \/ \E m \in Reach(n) : store[m].at > show[n].at

(* It ends for a better one, or to read the storages, and is started again. *)
End(n) ==
  /\ eng[n] = "run" /\ conn[n] /\ link[n] /\ (~Leads(n) \/ MustStartOver(n))
  /\ eng' = Set(eng, n, "stand") /\ show' = Set(show, n, Empty)
  /\ conn' = Set(conn, n, FALSE) /\ link' = Set(link, n, FALSE)
  /\ seesLead' = Set(seesLead, n, FALSE) /\ seesRun' = Set(seesRun, n, FALSE)
  /\ rivals' = Set(rivals, n, FALSE) /\ dropped' = Set(dropped, n, FALSE)
  /\ ran' = Set(ran, n, FALSE) /\ news' = Set(news, n, FALSE)
  /\ UNCHANGED <<hub, mesh, store, clock, last, faults, cuts>>

Goes(n) == eng[n] = "run" /\ Leads(n) /\ conn[n] /\ ~MustStartOver(n)

Settle(n) ==
  /\ Goes(n) /\ (rivals[n] # seesLead[n] \/ dropped[n] \/ ran[n])
  /\ rivals' = Set(rivals, n, seesLead[n]) /\ dropped' = Set(dropped, n, FALSE) /\ ran' = Set(ran, n, FALSE)
  /\ UNCHANGED <<hub, mesh, eng, conn, link, seesLead, seesRun, news, show, store, clock, last, faults, cuts>>

Put(n, s) == store' = [m \in Nodes |-> IF m \in Reach(n) THEN Newer(s, store[m]) ELSE store[m]]

(* compare_stored: every key again. *)
Rewrite(n) ==
  /\ Goes(n) /\ ~seesRun[n] /\ news[n] /\ ~dropped[n]
  /\ news' = Set(news, n, FALSE)
  /\ clock' = IF Again = "new" THEN clock + 1 ELSE clock
  /\ LET s == IF Again = "new" THEN [at |-> clock + 1, has |-> show[n].has] ELSE show[n]
     IN  show' = Set(show, n, s) /\ Put(n, s)
  /\ UNCHANGED <<hub, mesh, eng, conn, link, seesLead, seesRun, know, last, faults, cuts>>

EngineStep == \E n \in Nodes : Link(n) \/ Lose(n) \/ HearLead(n) \/ HearRun(n) \/ Take(n) \/ End(n) \/ Settle(n) \/ Rewrite(n)

----------------------------------------------------------------------------
(* What happens to them. *)

(* Every token has arrived and no engine has anything left to do. *)
Quiet == ~ENABLED EngineStep

(* The operator changes something. *)
Change(n) ==
  /\ eng[n] = "run" /\ conn[n] /\ link[n] /\ last < MaxChanges
  /\ Quiet
  /\ last' = last + 1 /\ clock' = clock + 1
  /\ LET s == [at |-> clock + 1, has |-> show[n].has \cup {last + 1}] IN show' = Set(show, n, s) /\ Put(n, s)
  /\ UNCHANGED <<hub, mesh, eng, conn, link, seesLead, seesRun, know, news, faults, cuts>>

(* Hubs that meet: the storages take the newer write, and an engine that runs hears of the other hub. *)
Meet(h, m) ==
  /\ store' = IF m /\ h[1] /\ h[2] THEN [n \in Nodes |-> Newer(store[1], store[2])] ELSE store
  /\ news' = [n \in Nodes |-> news[n] \/ (m /\ h[1] /\ h[2] /\ link[n] /\ conn[n])]

HubUp(n) ==
  /\ ~hub[n] /\ hub' = Set(hub, n, TRUE) /\ Meet(Set(hub, n, TRUE), mesh)
  /\ eng' = Set(eng, n, IF eng[n] = "off" THEN "stand" ELSE eng[n])
  /\ UNCHANGED <<mesh, conn, link, seesLead, seesRun, know, show, clock, last, faults, cuts>>

HubCrash(n) ==
  /\ hub[n] /\ faults < MaxFaults /\ faults' = faults + 1
  /\ hub' = Set(hub, n, FALSE) /\ conn' = Set(conn, n, FALSE)
  /\ UNCHANGED <<mesh, eng, link, seesLead, seesRun, know, news, show, store, clock, last, cuts>>

SwitchOff(n) ==
  /\ hub[n] /\ faults < MaxFaults /\ faults' = faults + 1
  /\ hub' = Set(hub, n, FALSE) /\ eng' = Set(eng, n, "off") /\ show' = Set(show, n, Empty)
  /\ conn' = Set(conn, n, FALSE) /\ link' = Set(link, n, FALSE)
  /\ seesLead' = Set(seesLead, n, FALSE) /\ seesRun' = Set(seesRun, n, FALSE)
  /\ rivals' = Set(rivals, n, FALSE) /\ dropped' = Set(dropped, n, FALSE)
  /\ ran' = Set(ran, n, FALSE) /\ news' = Set(news, n, FALSE)
  /\ UNCHANGED <<mesh, store, clock, last, cuts>>

Cut ==
  /\ mesh /\ faults < MaxFaults /\ cuts < MaxCuts /\ faults' = faults + 1 /\ cuts' = cuts + 1
  /\ mesh' = FALSE
  /\ UNCHANGED <<hub, eng, conn, link, seesLead, seesRun, know, news, show, store, clock, last>>

Heal ==
  /\ ~mesh /\ mesh' = TRUE /\ Meet(hub, TRUE)
  /\ UNCHANGED <<hub, eng, conn, link, seesLead, seesRun, know, show, clock, last, faults, cuts>>

Next == EngineStep \/ Cut \/ Heal \/ \E n \in Nodes : Change(n) \/ HubUp(n) \/ HubCrash(n) \/ SwitchOff(n)

Spec == Init /\ [][Next]_vars /\ WF_vars(EngineStep)

----------------------------------------------------------------------------
(* What must hold. *)

(* With both hubs up and linked, one engine sends in the end. *)
OneSender == (Quiet /\ Met) => Cardinality(Senders) = 1

(* While a hub is up, the lights are never left alone. *)
Lit == (Quiet /\ \E n \in Nodes : hub[n]) => Senders # {}

(* Things do get quiet. *)
Settles == <>[]Quiet

(* The last change an operator made is still there when both machines are, after a cut too. *)
LastStays == (Quiet /\ Met /\ last > 0) => \A n \in Senders : last \in show[n].has
=============================================================================
