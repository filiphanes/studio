-------------------------------- MODULE files --------------------------------
(* One path of a folder that every agent keeps a copy of ("Files" in MESH.md, "The library" and "Deletions"), as it is built
   in core/src/files.rs and core/src/gone.rs.

   A version is its content and its time. An agent's log says of the path when it was deleted and which version (m; every
   version up to that time is covered), or that the file is back (m = 0).

   What is assumed: agents that reach each other answer; a pass over the folder (take_deletions, then pull_folder) is one
   step, and so is a change with its `forward`; one show clock; what a log says is never of the same
   millisecond as another entry (a pass notes 2 * clock - 1, an act 2 * clock). Not in the model: folders, disk space, the 90 days.

   To check it: as pair.tla says, with files for pair. *)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Agents,
  Acts,         \* what may be done: "upload", "delete", "restore", "rename" (another file gets this name), "hand" (a file is
                \* copied onto the disk, with a time of its own, up to MaxAhead ahead of the show clock)
  MaxActs, MaxAhead,
  MaxAway,      \* how many times an agent goes away
  TieByHash,    \* of two contents with one time, one stays: here the higher number (the code; FALSE is how it was)
  UploadAfter   \* an upload is always later than the version it replaces (the code; FALSE is how it was)

VARIABLES file, log, trash, away, clock, acts, aways, dead, last

vars == <<file, log, trash, away, clock, acts, aways, dead, last>>

None == [m |-> 0, c |-> 0]                  \* c: the content, a number of its own for each new one
NoEntry == [at |-> 0, m |-> 0]
Max(a, b) == IF a > b THEN a ELSE b
Near(a) == IF away[a] THEN {a} ELSE {b \in Agents : ~away[b]}   \* an agent that is away runs, alone
Has(a) == file[a] # None
Over(v, w) == v.m > w.m \/ (TieByHash /\ v.m = w.m /\ v.c > w.c)      \* version v replaces w
Covers(e, m) == e.m > 0 /\ m <= e.m
Add(old, e) == IF e.at > old.at THEN e ELSE old
Back(e, at) == IF e.m > 0 THEN [at |-> Max(at, e.at + 1), m |-> 0] ELSE e

Init ==
  /\ file = [a \in Agents |-> None] /\ log = [a \in Agents |-> NoEntry]
  /\ trash = [a \in Agents |-> None]        \* what the last deletion moved away
  /\ away = [a \in Agents |-> FALSE]
  /\ clock = 1 /\ acts = 0 /\ aways = 0
  /\ dead = {}                              \* contents that were deleted and not given back
  /\ last = 0                               \* the content that the last act put there, 0 when none is meant to win

Act(kind) == /\ kind \in Acts /\ acts < MaxActs /\ acts' = acts + 1 /\ clock' = clock + 1
             /\ UNCHANGED <<away, aways>>
New == acts + 1

Upload(a) ==
  /\ Act("upload")
  /\ LET m == IF UploadAfter THEN Max(clock, Max(file[a].m, log[a].m) + 1) ELSE clock
         seen == \A b \in Agents : file[b] = file[a] /\ log[b].m <= log[a].m
     IN /\ file' = [file EXCEPT ![a] = [m |-> m, c |-> New]]
        \* Meant to win over what this agent has seen, and over what is older anyway.
        /\ last' = IF seen \/ \A b \in Agents : m > Max(file[b].m, log[b].m) THEN New ELSE 0
  /\ UNCHANGED <<log, trash, dead>>

Delete(a) ==
  /\ Act("delete") /\ Has(a)
  /\ LET gone == {b \in Near(a) : file[b] = file[a]}
     IN /\ file' = [b \in Agents |-> IF b \in gone THEN None ELSE file[b]]
        /\ log' = [b \in Agents |-> IF b \in gone THEN Add(log[b], [at |-> 2 * clock, m |-> file[a].m]) ELSE log[b]]
        /\ trash' = [b \in Agents |-> IF b \in gone THEN file[a] ELSE None]
  /\ dead' = dead \cup {file[a].c} /\ last' = 0

Restore(a) ==
  /\ Act("restore")
  /\ LET back == {b \in Near(a) : trash[b] # None /\ ~Has(b)}
     IN /\ back # {} /\ \A b \in Near(a) : ~Has(b)
        /\ file' = [b \in Agents |-> IF b \in back THEN trash[b] ELSE file[b]]
        /\ log' = [b \in Agents |-> IF b \in back THEN Back(log[b], 2 * clock) ELSE log[b]]
        /\ trash' = [b \in Agents |-> IF b \in back THEN None ELSE trash[b]]
        /\ LET c == trash[CHOOSE b \in back : TRUE].c IN dead' = dead \ {c}
        /\ last' = 0                        \* a newer version elsewhere stays

(* A file that was elsewhere gets this name, which no agent uses, and keeps its time. *)
Rename(a) ==
  /\ Act("rename") /\ \A b \in Agents : ~Has(b)
  /\ \E m \in 1..clock :
       /\ file' = [b \in Agents |-> IF b \in Near(a) THEN [m |-> m, c |-> New] ELSE file[b]]
       /\ log' = [b \in Agents |-> IF b \in Near(a) THEN Back(log[b], 2 * clock) ELSE log[b]]
  /\ last' = New
  /\ UNCHANGED <<trash, dead>>

Hand(a) ==
  /\ Act("hand")
  /\ \E m \in 1..(clock + MaxAhead) : file' = [file EXCEPT ![a] = [m |-> m, c |-> New]]
  /\ last' = 0                              \* nothing says which one is meant: its time decides
  /\ UNCHANGED <<log, trash, dead>>

(* take_deletions, then pull_folder. *)
Pass(a) ==
  LET others == Near(a) \ {a}
      entry == IF \E b \in others : log[b].at > log[a].at
               THEN log[CHOOSE b \in others : \A x \in others : log[b].at >= log[x].at] ELSE NoEntry
      goes == entry.at > 0 /\ Has(a) /\ Covers(entry, file[a].m)
      left == IF goes THEN None ELSE file[a]
      log1 == Add(log[a], entry)
      log2 == IF left # None /\ Covers(log1, left.m) THEN Back(log1, 2 * clock - 1) ELSE log1
      newer == {b \in others : Has(b) /\ Over(file[b], left) /\ ~Covers(log2, file[b].m)}
  IN /\ log' = [log EXCEPT ![a] = log2]
     /\ \/ newer = {} /\ file' = [file EXCEPT ![a] = left]
        \/ \E b \in newer : (\A x \in newer : ~Over(file[x], file[b])) /\ file' = [file EXCEPT ![a] = file[b]]
     /\ UNCHANGED <<trash, away, clock, acts, aways, dead, last>>

Leave(a) == /\ ~away[a] /\ aways < MaxAway /\ aways' = aways + 1 /\ away' = [away EXCEPT ![a] = TRUE]
            /\ UNCHANGED <<file, log, trash, clock, acts, dead, last>>
Return(a) == /\ away[a] /\ away' = [away EXCEPT ![a] = FALSE]
             /\ UNCHANGED <<file, log, trash, clock, acts, aways, dead, last>>

APass == \E a \in Agents : Pass(a)
Next == APass \/ \E a \in Agents : Upload(a) \/ Delete(a) \/ Restore(a) \/ Rename(a) \/ Hand(a) \/ Leave(a) \/ Return(a)
Spec == Init /\ [][Next]_vars /\ WF_vars(APass)

----------------------------------------------------------------------------
(* Everybody is here, and a pass changes nothing any more. *)
Settled == (\A a \in Agents : ~away[a]) /\ ~ENABLED <<APass>>_vars

Same == Settled => \A a, b \in Agents : file[a] = file[b]

(* What somebody uploaded or renamed last is there. *)
LastStays == (Settled /\ last > 0) => \A a \in Agents : file[a].c = last

(* What was deleted does not come back by itself. *)
DeletedStays == Settled => \A a \in Agents : file[a].c \notin dead

(* Passes come to an end. *)
Settles == <>[](~ENABLED <<APass>>_vars)
=============================================================================
