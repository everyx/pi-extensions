# Changelog

## [1.12.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.11.1...pi-subagent-v1.12.0) (2026-12-27)


### Features

* **pi-subagent:** set default sub-agent model and thinking via env ([3aee318](https://github.com/everyx/pi-extensions/commit/3aee3183602f70ed9af5957dec4525aa39c1272d))
* **pi-ui, pi-subagent:** show model and thinking on Agents widget rows ([43047eb](https://github.com/everyx/pi-extensions/commit/43047ebf9d2554311be898ccb73b9596ca66b47a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.6.0

## [1.11.1](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.11.0...pi-subagent-v1.11.1) (2026-12-09)


### Bug Fixes

* **pi-subagent:** retry a report on evidence, not on our own silence ([27f43dd](https://github.com/everyx/pi-extensions/commit/27f43dde38b17e05bb8e1bd35b075796cfb0e0c4))

## [1.11.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.10.0...pi-subagent-v1.11.0) (2026-12-09)


### Features

* **pi-subagent:** queue sub-agents behind a per-session cap ([b0d4af9](https://github.com/everyx/pi-extensions/commit/b0d4af9eadaeae82171a2fb7cccddce44992ef57))
* **pi-subagent:** show pi's retry backoff on the agent row ([d8f67d4](https://github.com/everyx/pi-extensions/commit/d8f67d48ab33c7d68c4880861463b20bf714642a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.5.0

## [1.10.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.9.0...pi-subagent-v1.10.0) (2026-12-04)


### Features

* **pi-subagent:** bill a child session's model usage into the parent's totals ([373232a](https://github.com/everyx/pi-extensions/commit/373232af4792357ca3596e04abd8ae078308d6ab))
* **pi-subagent:** bill a running child's spend every 5s, and let it be turned off ([bfa83d4](https://github.com/everyx/pi-extensions/commit/bfa83d48de8671f76b1c6100961e2a06b6fe9faf))


### Bug Fixes

* **pi-subagent:** issue one bill at a time so a raced read cannot re-bill ([31a7736](https://github.com/everyx/pi-extensions/commit/31a7736dcc5a2f83abd0620a63e5a11f3b36719c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.4.1

## [1.9.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.8.0...pi-subagent-v1.9.0) (2026-12-02)


### Features

* **pi-subagent:** an agent keeps its id when its session is resumed ([192c821](https://github.com/everyx/pi-extensions/commit/192c8211c93bdd1e92994496b0d0bf00a82993c8))
* **pi-subagent:** keep running agents alive across a reload ([9fb2e0c](https://github.com/everyx/pi-extensions/commit/9fb2e0cdb070db17b8f017ee1c5ea212a6368827))


### Bug Fixes

* **pi-subagent:** end the live tree when its conversation ends ([b994d52](https://github.com/everyx/pi-extensions/commit/b994d528b29e219fac640ca9c7a8e656aa1e5b1c))
* **pi-subagent:** keep reload-era callbacks off the dead extension handle ([3f5b5c7](https://github.com/everyx/pi-extensions/commit/3f5b5c730696e53ce265113bda79456a102365bb))
* **pi-subagent:** let a resident grandchild go idle on the root's rows ([4e48147](https://github.com/everyx/pi-extensions/commit/4e48147f28aec5684e7dc4882b4a7d1b0d663fe4))
* **pi-subagent:** stop an idle agent from showing its last output line ([a07ea4d](https://github.com/everyx/pi-extensions/commit/a07ea4d919fc33e1e08496ee68e1c540178b503a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.4.0

## [1.8.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.7.0...pi-subagent-v1.8.0) (2026-10-31)


### Features

* **pi-subagent:** say why to delegate, not just when ([d33d918](https://github.com/everyx/pi-extensions/commit/d33d9188f15366a61161388ad37520e19fdf72c3))


### Bug Fixes

* **pi-subagent:** a tool whitelist must not cut the child's lifeline ([01ddee8](https://github.com/everyx/pi-extensions/commit/01ddee822b641ddac2b8c60d4f00093b841cdaac))

## [1.7.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.6.0...pi-subagent-v1.7.0) (2026-10-30)


### Features

* **pi-subagent:** stop a sub-agent from delegating further ([aac3bdb](https://github.com/everyx/pi-extensions/commit/aac3bdb2d1d1ab649102de552315b8818a94c528))

## [1.6.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.5.1...pi-subagent-v1.6.0) (2026-10-24)


### Features

* **pi-subagent:** say why a sub-agent ended, and that it can be resumed ([b306ca0](https://github.com/everyx/pi-extensions/commit/b306ca0b8d7d1ac1fea63d7590cc8de0456ba60b))


### Bug Fixes

* **pi-subagent:** deliver a report again when pi lost it ([fc17770](https://github.com/everyx/pi-extensions/commit/fc177708b71307a146977c3a66607d7777495d9e))
* **pi-subagent:** tell the model what to do instead of waiting ([73dcf65](https://github.com/everyx/pi-extensions/commit/73dcf6529a892a9c7349de3db3b28e965d048075))

## [1.5.1](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.5.0...pi-subagent-v1.5.1) (2026-10-20)


### Bug Fixes

* **pi-subagent:** deliver completion reports as steering, not follow-ups ([fb06f47](https://github.com/everyx/pi-extensions/commit/fb06f4746185e1e39bc40c2b47ed7d88a05c2fd6))
* **pi-subagent:** state that the report arrives, not that the model must wait ([7e65fd3](https://github.com/everyx/pi-extensions/commit/7e65fd3161cf98ab130676ba360af711f100243d))

## [1.5.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.4.0...pi-subagent-v1.5.0) (2026-10-20)


### Features

* **pi-subagent:** continue a session instead of starting over ([347f76f](https://github.com/everyx/pi-extensions/commit/347f76fceda4cea494d85d55b3ab1fb2b3165a84))
* **pi-subagent:** every spawn returns immediately ([fb00a6c](https://github.com/everyx/pi-extensions/commit/fb00a6ccb7812ef22e1f5d525a10ac263575cc1a))


### Bug Fixes

* **pi-subagent:** make the drain rule independent of the TUI ([fb09d7d](https://github.com/everyx/pi-extensions/commit/fb09d7d957ceacb795f6d9192f3e2a6597ffa404))
* **pi-subagent:** one file for the copy the model reads, and a budget ([ca25e77](https://github.com/everyx/pi-extensions/commit/ca25e778b2d38dc1c2c3727a2e4a9a1e7339c63e))
* **pi-subagent:** stop a resident nested agent from spinning forever ([f534f93](https://github.com/everyx/pi-extensions/commit/f534f93f4c86f0ed338b9a30467b6e07eb7d2dd9))
* **pi-subagent:** stop an empty session file from resuming as a blank one ([801c8a2](https://github.com/everyx/pi-extensions/commit/801c8a225374cbfe92b08e91610834687813139e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.3.0

## [1.4.0](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.3.7...pi-subagent-v1.4.0) (2026-10-12)


### Features

* **pi-subagent:** show a queued report line until its card lands ([40398f2](https://github.com/everyx/pi-extensions/commit/40398f2980220cfaa52a3ed59519cb40ce5a3a83))


### Bug Fixes

* **pi-subagent:** launch the child pi through node on Windows ([fed362e](https://github.com/everyx/pi-extensions/commit/fed362e31c7a0e11dbe83f6c9685a64f6d47525a)), closes [#32](https://github.com/everyx/pi-extensions/issues/32)

## [1.3.7](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.3.6...pi-subagent-v1.3.7) (2026-09-11)


### Bug Fixes

* **pi-subagent:** cascade widget-row removal down the spawn subtree ([ebe4f59](https://github.com/everyx/pi-extensions/commit/ebe4f59b4123d44788c22c09ba122cd7216fa476))
* **pi-subagent:** route a woken agent's output to the widget ([092f793](https://github.com/everyx/pi-extensions/commit/092f793a97d139d51eff7f1de91692ceebc2e362))
* **pi-subagent:** stop the completion card reading as a spawn ([a6cf5c4](https://github.com/everyx/pi-extensions/commit/a6cf5c40eb8bf9c9362c7fe549a773c59ee4a5a1))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.2.0

## [1.3.6](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.3.5...pi-subagent-v1.3.6) (2026-09-01)


### Bug Fixes

* **pi-subagent:** agent_spawn title → required label — short, single name end-to-end ([963d04f](https://github.com/everyx/pi-extensions/commit/963d04f483003a31cb07702272a0f679456c56df))
* **pi-subagent:** persistent foreground widget row registers as idle, not done ([8499866](https://github.com/everyx/pi-extensions/commit/849986608ea3e380d1e2e8bbb492f0c3a361f47f))
* **pi-subagent:** rot sweep — dead PI_SUBAGENT_PARENT + steer leftovers, stale docs/SPEC, files += README.zh.md ([f2ef35f](https://github.com/everyx/pi-extensions/commit/f2ef35fecfc6af9b5feae653766d72ceb7c71cc1))
* single-source the display surface — counterParts, agentTitle, iconForStatus ([d698d29](https://github.com/everyx/pi-extensions/commit/d698d29b42d6af27fb445cd39353ed749fb45c7c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.1.2

## [1.3.5](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.3.4...pi-subagent-v1.3.5) (2026-08-31)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.1.1

## [1.3.4](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.3.3...pi-subagent-v1.3.4) (2026-08-31)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.1.0

## [1.3.3](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.3.2...pi-subagent-v1.3.3) (2026-08-30)


### Bug Fixes

* correct display bugs an LLM reader would trust ([3ee8501](https://github.com/everyx/pi-extensions/commit/3ee8501e304468864f359e017d9008643530ffa9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.0.3

## [1.3.2](https://github.com/everyx/pi-extensions/compare/pi-subagent-v1.3.1...pi-subagent-v1.3.2) (2026-08-29)


### Bug Fixes

* **release:** migrate to release-please for correct workspace/catalog resolution ([e3b51e4](https://github.com/everyx/pi-extensions/commit/e3b51e421d7679f7c00739646f97d770dd0ff2aa))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @everyx/pi-ui bumped to 1.0.2
