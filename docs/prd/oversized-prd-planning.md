# MAOP Oversized PRD Planning 

Product requirements for planning at multiple levels 

## **Problem and outcome** 

A single planning pass works when the planner can write all executable tasks directly. A product-level PRD can contain several outcomes that each need discovery or their own plan. The project owner releases one PRD through normal intake. MAOP plans it as deeply as needed, runs the ready work, and presents a verified result or a specific blocker or decision. 

## **How MAOP determines size** 

The planner assesses the work at intake and again on each child brief. Size is measured by whether the planner can define executable work from the available context. Criteria include the outcomes, scope, dependencies, and the project’s limits for an assignment. 

- **Single task.** One catalog role can deliver one bounded outcome with the available context, clear acceptance criteria, and a feasible execution budget. Route it directly to that role. 

- **One planning pass.** The planner can specify every necessary task now, with a role, bounded scope, acceptance criteria, and dependencies. Use a single plan even if it contains several tasks or roles. 

- **Oversized.** At least one substantial outcome still needs its own plan before its executable tasks can be specified confidently. Create a child brief for that outcome and send it through planning. Other branches can become executable immediately. 

- **Decision or blocker.** When progress depends on the owner choosing an outcome, changing scope, or granting approval, record that specific decision. Surface missing source material as a blocker on the affected branch. Document length alone never determines the planning path. 

## **Example** 

A long PRD that fully specifies a single documentation change can route straight to a writer. A short brief to launch athlete video feedback can require separate planning for video upload and coach access. Upload may need its own plan for resuming interrupted transfers and making the video playable. Coach feedback waits for the verified video-sharing prerequisite where the plan requires it. 

## **Stop conditions** 

Configure limits for planning depth and total generated work per intake. Stop a branch when it reaches a limit or a replan makes no progress toward executable tasks. Record what remains unresolved and what can unblock it. Keep independent work moving within the project’s limits. 

## **Workflow requirements** 

- **Keep one durable work tree.** Every child brief and task inherits the project by default and links to its parent, the source PRD revision, and relevant requirements. Child briefs carry their own outcome, scope, and acceptance criteria. Executable tasks also name a catalog role and prerequisites. 

- **Validate each plan before dispatch.** Record why the planner chose a task, a flat plan, or a child brief. Resolve prerequisite names to task records and reject missing or circular dependencies. Applying a plan again after a retry must preserve the existing work tree and avoid duplicate children. 

- **Run work as it becomes eligible.** Use the project’s worker pool to run independent work in parallel within its concurrency limit. Hold dependent execution until its prerequisites are verified. Route owner decisions to the inbox with the affected work. 

- **Verify the parent result.** For an assemble parent, MAOP builds its delivery from the exact verified child outputs without an execution agent. For a combine parent, an owning role produces the combined result. In both cases an independent verifier checks the result against the parent’s own criteria. The parent stays open when a criterion fails. 

- **Make progress visible.** From the parent, the owner can follow the child briefs, see dependencies and blockers, find decisions that need them, and open the verified results. Expose the work tree and statuses to the dashboard workflow map. 

## **Acceptance checks** 

|**Scenario**|**Expected result**|
|---|---|
|**Size is based on work**|A long, bounded fixture routes directly. A fully specified multi-task fixture<br>uses one plan. A short, broad fixture creates a child brief that goes through<br>a second planning pass.|
|**One release starts the tree**|In a named project with zero workers and a limit of two, release one<br>oversized PRD. The pool starts automatically. Show a second planning pass,<br>parallel work, and a dependent task that waits. All descendants stay in the<br>project.|
|**Interruptions stay local**|A branch hits a decision, blocker, or planning limit and shows why.<br>Independent work continues. Retrying a plan creates no duplicate children.|
|**The original PRD governs**<br>**closure**|Each child passes, but the parent stays open when an original criterion is<br>unmet. Once satisfied, the parent shows the independently verified result<br>and links to the exact child output versions.|



## **Release demonstration** 

Repeat the one-release scenario through normal intake with a live runner. Show the work tree and final result in the dashboard. Nobody resubmits a child brief, starts a worker, or repairs dependencies by hand. 

