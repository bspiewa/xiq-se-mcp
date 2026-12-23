# search_api: comparison of search methods

Snapshot from 2026-12-17. The script that generated it was removed after the decision (git history up to 0.2.0).

Schema: 26.11.10.77, 141 queries and 127 mutations. Node v24.22.1, darwin-arm64.

- Queries and mutations are ranked in separate lists, as in `search_api`.
- R@k: share of questions with at least one acceptable operation in the first k.
- MRR: mean of 1/position of the first acceptable operation (0 if not returned).
- No results: the engine returned nothing at all (only BM25 can).
- Held-out sets `kind`; for dev it comes from the expected operations.
- The synonym dictionary and own descriptions were written with the **dev** questions in view.
- B already repeats the name three times, so C differs only in how fields are normalised (BM25F). B1 shows what the name weight is worth.
- Embedded text: operation name split into words, description, argument names, result type. Models are int8 (q8) ONNX, run by native `onnxruntime-node`.

## held-out, EN

| Variant                               | n   | R@1 | R@3 | R@5 | MRR  | No correct in top 5 | No results |
| ------------------------------------- | --- | --- | --- | --- | ---- | ------------------- | ---------- |
| A. BM25, no synonyms                  | 80  | 53% | 70% | 76% | 0.64 | 24%                 | 4%         |
| B. BM25 + synonyms (current)          | 80  | 55% | 73% | 79% | 0.66 | 21%                 | 3%         |
| B1. B with name weight x1 (control)   | 80  | 54% | 73% | 79% | 0.65 | 21%                 | 3%         |
| C. BM25F name x3, text x1, + synonyms | 80  | 54% | 70% | 80% | 0.65 | 20%                 | 3%         |
| D. all-MiniLM-L6-v2                   | 80  | 50% | 69% | 80% | 0.62 | 20%                 | 0%         |
| E. multilingual-e5-small              | 80  | 50% | 69% | 75% | 0.62 | 25%                 | 0%         |
| F. RRF (k=60) of B and E              | 80  | 49% | 73% | 83% | 0.64 | 18%                 | 0%         |

## held-out, PL

| Variant                               | n   | R@1 | R@3 | R@5 | MRR  | No correct in top 5 | No results |
| ------------------------------------- | --- | --- | --- | --- | ---- | ------------------- | ---------- |
| A. BM25, no synonyms                  | 80  | 15% | 31% | 34% | 0.23 | 66%                 | 43%        |
| B. BM25 + synonyms (current)          | 80  | 16% | 33% | 34% | 0.25 | 66%                 | 43%        |
| B1. B with name weight x1 (control)   | 80  | 18% | 30% | 35% | 0.25 | 65%                 | 43%        |
| C. BM25F name x3, text x1, + synonyms | 80  | 16% | 29% | 34% | 0.24 | 66%                 | 43%        |
| D. all-MiniLM-L6-v2                   | 80  | 20% | 35% | 43% | 0.31 | 57%                 | 0%         |
| E. multilingual-e5-small              | 80  | 34% | 56% | 63% | 0.48 | 38%                 | 0%         |
| F. RRF (k=60) of B and E              | 80  | 28% | 57% | 66% | 0.45 | 34%                 | 0%         |

## dev, EN

| Variant                               | n   | R@1 | R@3 | R@5 | MRR  | No correct in top 5 | No results |
| ------------------------------------- | --- | --- | --- | --- | ---- | ------------------- | ---------- |
| A. BM25, no synonyms                  | 35  | 69% | 74% | 77% | 0.73 | 23%                 | 0%         |
| B. BM25 + synonyms (current)          | 35  | 89% | 97% | 97% | 0.93 | 3%                  | 0%         |
| B1. B with name weight x1 (control)   | 35  | 89% | 97% | 97% | 0.93 | 3%                  | 0%         |
| C. BM25F name x3, text x1, + synonyms | 35  | 89% | 97% | 97% | 0.93 | 3%                  | 0%         |
| D. all-MiniLM-L6-v2                   | 35  | 63% | 80% | 83% | 0.72 | 17%                 | 0%         |
| E. multilingual-e5-small              | 35  | 60% | 77% | 80% | 0.70 | 20%                 | 0%         |
| F. RRF (k=60) of B and E              | 35  | 74% | 83% | 83% | 0.80 | 17%                 | 0%         |

## dev, PL

| Variant                               | n   | R@1 | R@3 | R@5 | MRR  | No correct in top 5 | No results |
| ------------------------------------- | --- | --- | --- | --- | ---- | ------------------- | ---------- |
| A. BM25, no synonyms                  | 35  | 20% | 29% | 31% | 0.26 | 69%                 | 54%        |
| B. BM25 + synonyms (current)          | 35  | 23% | 29% | 31% | 0.27 | 69%                 | 54%        |
| B1. B with name weight x1 (control)   | 35  | 23% | 29% | 29% | 0.27 | 71%                 | 54%        |
| C. BM25F name x3, text x1, + synonyms | 35  | 23% | 26% | 29% | 0.27 | 71%                 | 54%        |
| D. all-MiniLM-L6-v2                   | 35  | 14% | 29% | 37% | 0.25 | 63%                 | 0%         |
| E. multilingual-e5-small              | 35  | 46% | 66% | 71% | 0.58 | 29%                 | 0%         |
| F. RRF (k=60) of B and E              | 35  | 49% | 71% | 71% | 0.60 | 29%                 | 0%         |

## By kind (R@5 / MRR)

### held-out, EN

| kind     | n   | A          | B          | B1         | C          | D          | E          | F          |
| -------- | --- | ---------- | ---------- | ---------- | ---------- | ---------- | ---------- | ---------- |
| mutation | 18  | 56% / 0.51 | 67% / 0.62 | 67% / 0.62 | 67% / 0.62 | 72% / 0.52 | 67% / 0.58 | 72% / 0.55 |
| query    | 62  | 82% / 0.67 | 82% / 0.67 | 82% / 0.66 | 84% / 0.66 | 82% / 0.65 | 77% / 0.63 | 85% / 0.66 |

### held-out, PL

| kind     | n   | A          | B          | B1         | C          | D          | E          | F          |
| -------- | --- | ---------- | ---------- | ---------- | ---------- | ---------- | ---------- | ---------- |
| mutation | 18  | 28% / 0.23 | 33% / 0.24 | 33% / 0.24 | 33% / 0.24 | 33% / 0.25 | 56% / 0.45 | 56% / 0.39 |
| query    | 62  | 35% / 0.24 | 34% / 0.25 | 35% / 0.25 | 34% / 0.24 | 45% / 0.32 | 65% / 0.49 | 69% / 0.47 |

### dev, EN

| kind     | n   | A          | B           | B1          | C           | D          | E          | F          |
| -------- | --- | ---------- | ----------- | ----------- | ----------- | ---------- | ---------- | ---------- |
| mutation | 6   | 33% / 0.13 | 83% / 0.84  | 83% / 0.84  | 83% / 0.84  | 50% / 0.28 | 50% / 0.23 | 50% / 0.45 |
| query    | 29  | 86% / 0.86 | 100% / 0.95 | 100% / 0.95 | 100% / 0.95 | 90% / 0.81 | 86% / 0.80 | 90% / 0.87 |

### dev, PL

| kind     | n   | A          | B          | B1         | C          | D          | E          | F          |
| -------- | --- | ---------- | ---------- | ---------- | ---------- | ---------- | ---------- | ---------- |
| mutation | 6   | 0% / 0.02  | 0% / 0.02  | 0% / 0.02  | 0% / 0.02  | 17% / 0.10 | 50% / 0.35 | 50% / 0.35 |
| query    | 29  | 38% / 0.31 | 38% / 0.32 | 34% / 0.32 | 34% / 0.32 | 41% / 0.28 | 76% / 0.62 | 76% / 0.65 |

## By question type, held-out (R@5 / MRR)

### held-out, EN

| type         | n   | A           | B           | B1          | C           | D           | E           | F           |
| ------------ | --- | ----------- | ----------- | ----------- | ----------- | ----------- | ----------- | ----------- |
| identifier   | 6   | 83% / 0.63  | 83% / 0.75  | 83% / 0.67  | 83% / 0.75  | 83% / 0.73  | 83% / 0.62  | 83% / 0.75  |
| jargon       | 2   | 100% / 0.67 | 100% / 0.67 | 100% / 0.67 | 100% / 0.60 | 100% / 0.60 | 100% / 1.00 | 100% / 0.75 |
| jargon-gap   | 4   | 50% / 0.50  | 50% / 0.54  | 50% / 0.54  | 50% / 0.55  | 75% / 0.20  | 75% / 0.27  | 75% / 0.46  |
| natural      | 44  | 84% / 0.71  | 89% / 0.72  | 86% / 0.73  | 89% / 0.72  | 82% / 0.68  | 75% / 0.64  | 91% / 0.68  |
| pdf-grounded | 15  | 53% / 0.44  | 53% / 0.48  | 60% / 0.49  | 53% / 0.49  | 73% / 0.49  | 67% / 0.50  | 60% / 0.50  |
| short        | 6   | 100% / 0.92 | 100% / 0.92 | 100% / 0.81 | 100% / 0.79 | 83% / 0.77  | 83% / 0.85  | 83% / 0.78  |
| vague        | 3   | 33% / 0.14  | 33% / 0.14  | 33% / 0.12  | 67% / 0.18  | 67% / 0.46  | 67% / 0.68  | 67% / 0.26  |

### held-out, PL

| type         | n   | A          | B          | B1         | C          | D          | E           | F           |
| ------------ | --- | ---------- | ---------- | ---------- | ---------- | ---------- | ----------- | ----------- |
| identifier   | 6   | 33% / 0.21 | 33% / 0.33 | 33% / 0.33 | 33% / 0.33 | 50% / 0.40 | 67% / 0.49  | 83% / 0.54  |
| jargon       | 2   | 50% / 0.50 | 50% / 0.50 | 50% / 0.50 | 50% / 0.13 | 50% / 0.22 | 100% / 0.42 | 100% / 0.75 |
| jargon-gap   | 4   | 0% / 0.00  | 0% / 0.00  | 0% / 0.00  | 0% / 0.00  | 25% / 0.26 | 0% / 0.05   | 0% / 0.05   |
| natural      | 44  | 34% / 0.23 | 36% / 0.26 | 36% / 0.26 | 36% / 0.26 | 43% / 0.28 | 64% / 0.52  | 68% / 0.48  |
| pdf-grounded | 15  | 40% / 0.22 | 40% / 0.22 | 47% / 0.23 | 40% / 0.22 | 53% / 0.39 | 60% / 0.44  | 60% / 0.31  |
| short        | 6   | 50% / 0.50 | 33% / 0.36 | 33% / 0.36 | 33% / 0.36 | 33% / 0.37 | 83% / 0.68  | 83% / 0.76  |
| vague        | 3   | 0% / 0.00  | 0% / 0.00  | 0% / 0.00  | 0% / 0.00  | 0% / 0.01  | 67% / 0.21  | 67% / 0.21  |

## Speed

| Variant | Index build (ms) | Query median (ms) | Query mean (ms) |
| ------- | ---------------- | ----------------- | --------------- |
| A       | 3                | 0.02              | 0.05            |
| B       | 1                | 0.02              | 0.02            |
| B1      | 1                | 0.02              | 0.02            |
| C       | 1                | 0.06              | 0.06            |
| D       | 374              | 1.19              | 1.47            |
| E       | 775              | 1.88              | 2.13            |
| F       | 781              | 1.94              | 2.16            |

Index build excludes loading the model: Xenova/all-MiniLM-L6-v2 1388 ms, Xenova/multilingual-e5-small 5704 ms (includes the download on a first run).

## Ten most frequent mistakes per variant

A mistake is a question whose first result is not acceptable; counted over both sets and both languages.

### A. BM25, no synonyms

| Expected                                  | Got first                      | Count | Not in top 5 | Example question                                                   |
| ----------------------------------------- | ------------------------------ | ----- | ------------ | ------------------------------------------------------------------ |
| network.devices                           | (no results)                   | 5     | 5            | które urządzenia są teraz niedostępne (dev, pl)                    |
| network.device                            | (no results)                   | 5     | 5            | is 10.1.1.5 reachable (held-out, en)                               |
| network.siteByLocation                    | network.sites                  | 4     | 0            | details of site /World/Poland/Poznan (held-out, en)                |
| inventory.createArchive                   | (no results)                   | 3     | 3            | zrób kopię zapasową konfiguracji przełącznika (dev, pl)            |
| accessControl.endSystemByMac              | accessControl.macLocksWithMacs | 3     | 0            | gdzie jest podłączony klient o tym adresie MAC (dev, pl)           |
| policy.roles                              | policy.role                    | 3     | 0            | roles defined in a policy domain (dev, en)                         |
| workflows.activeExecutions                | workflows.workflow             | 3     | 0            | workflows currently executing (held-out, en)                       |
| network.deviceBySerialNumber              | (no results)                   | 2     | 2            | znajdź urządzenie po numerze seryjnym (dev, pl)                    |
| network.discoveredDevices                 | (no results)                   | 2     | 2            | nowo wykryte urządzenia jeszcze niedodane do zarządzania (dev, pl) |
| accessControl.registeredDevicesByUsername | (no results)                   | 2     | 2            | urządzenia zarejestrowane przez gościa (dev, pl)                   |

### B. BM25 + synonyms (current)

| Expected                                  | Got first                                | Count | Not in top 5 | Example question                                                   |
| ----------------------------------------- | ---------------------------------------- | ----- | ------------ | ------------------------------------------------------------------ |
| network.devices                           | (no results)                             | 5     | 5            | które urządzenia są teraz niedostępne (dev, pl)                    |
| network.device                            | (no results)                             | 5     | 5            | is 10.1.1.5 reachable (held-out, en)                               |
| network.siteByLocation                    | network.sites                            | 4     | 0            | details of site /World/Poland/Poznan (held-out, en)                |
| policy.roles                              | policy.role                              | 3     | 0            | roles defined in a policy domain (dev, en)                         |
| network.deviceBySerialNumber              | (no results)                             | 2     | 2            | znajdź urządzenie po numerze seryjnym (dev, pl)                    |
| network.discoveredDevices                 | (no results)                             | 2     | 2            | nowo wykryte urządzenia jeszcze niedodane do zarządzania (dev, pl) |
| accessControl.nacRules                    | accessControl.applianceDataForNacEngines | 2     | 2            | reguły w konfiguracji NAC (dev, pl)                                |
| accessControl.registeredDevicesByUsername | (no results)                             | 2     | 2            | urządzenia zarejestrowane przez gościa (dev, pl)                   |
| inventory.archives                        | (no results)                             | 2     | 2            | lista kopii zapasowych konfiguracji (dev, pl)                      |
| inventory.createArchive                   | (no results)                             | 2     | 2            | zrób kopię zapasową konfiguracji przełącznika (dev, pl)            |

### B1. B with name weight x1 (control)

| Expected                                  | Got first             | Count | Not in top 5 | Example question                                                   |
| ----------------------------------------- | --------------------- | ----- | ------------ | ------------------------------------------------------------------ |
| network.siteByLocation                    | network.sites         | 6     | 0            | details of site /World/Poland/Poznan (held-out, en)                |
| network.devices                           | (no results)          | 5     | 5            | które urządzenia są teraz niedostępne (dev, pl)                    |
| network.device                            | (no results)          | 5     | 5            | is 10.1.1.5 reachable (held-out, en)                               |
| policy.roles                              | policy.role           | 3     | 0            | roles defined in a policy domain (dev, en)                         |
| network.deviceBySerialNumber              | (no results)          | 2     | 2            | znajdź urządzenie po numerze seryjnym (dev, pl)                    |
| network.discoveredDevices                 | (no results)          | 2     | 2            | nowo wykryte urządzenia jeszcze niedodane do zarządzania (dev, pl) |
| accessControl.nacRules                    | accessControl.engines | 2     | 2            | reguły w konfiguracji NAC (dev, pl)                                |
| accessControl.registeredDevicesByUsername | (no results)          | 2     | 2            | urządzenia zarejestrowane przez gościa (dev, pl)                   |
| inventory.archives                        | (no results)          | 2     | 2            | lista kopii zapasowych konfiguracji (dev, pl)                      |
| inventory.createArchive                   | (no results)          | 2     | 2            | zrób kopię zapasową konfiguracji przełącznika (dev, pl)            |

### C. BM25F name x3, text x1, + synonyms

| Expected                                  | Got first                         | Count | Not in top 5 | Example question                                                   |
| ----------------------------------------- | --------------------------------- | ----- | ------------ | ------------------------------------------------------------------ |
| network.devices                           | (no results)                      | 5     | 5            | które urządzenia są teraz niedostępne (dev, pl)                    |
| network.device                            | (no results)                      | 5     | 5            | is 10.1.1.5 reachable (held-out, en)                               |
| network.siteByLocation                    | network.sites                     | 4     | 0            | details of site /World/Poland/Poznan (held-out, en)                |
| policy.roles                              | policy.role                       | 3     | 0            | roles defined in a policy domain (dev, en)                         |
| network.deviceBySerialNumber              | (no results)                      | 2     | 2            | znajdź urządzenie po numerze seryjnym (dev, pl)                    |
| network.discoveredDevices                 | (no results)                      | 2     | 2            | nowo wykryte urządzenia jeszcze niedodane do zarządzania (dev, pl) |
| accessControl.nacRules                    | accessControl.nacEngineStatistics | 2     | 2            | reguły w konfiguracji NAC (dev, pl)                                |
| accessControl.registeredDevicesByUsername | (no results)                      | 2     | 2            | urządzenia zarejestrowane przez gościa (dev, pl)                   |
| inventory.archives                        | (no results)                      | 2     | 2            | lista kopii zapasowych konfiguracji (dev, pl)                      |
| inventory.createArchive                   | (no results)                      | 2     | 2            | zrób kopię zapasową konfiguracji przełącznika (dev, pl)            |

### D. all-MiniLM-L6-v2

| Expected                                  | Got first                       | Count | Not in top 5 | Example question                                                        |
| ----------------------------------------- | ------------------------------- | ----- | ------------ | ----------------------------------------------------------------------- |
| network.devices                           | network.discoveredDevices       | 3     | 0            | pokaż wszystkie przełączniki i wersje firmware (dev, pl)                |
| accessControl.nacEngineStatistics         | accessControl.engines           | 2     | 2            | CPU and memory load of access control appliances (dev, en)              |
| inventory.archives                        | accessControl.localUser         | 2     | 2            | lista kopii zapasowych konfiguracji (dev, pl)                           |
| network.devices                           | accessControl.engines           | 2     | 2            | pokaż model i wersję oprogramowania każdego przełącznika (held-out, pl) |
| accessControl.version                     | accessControl.configuration     | 2     | 2            | NAC version (held-out, en)                                              |
| accessControl.enforceAccessControlEngines | accessControl.createNacRule     | 2     | 2            | push the NAC configuration to the engines (held-out, en)                |
| network.device                            | accessControl.switchesForEngine | 2     | 1            | details of the switch at a given IP address (dev, en)                   |
| workflows.activeExecutions                | workflows.allWorkflows          | 2     | 1            | workflowy aktualnie wykonywane (held-out, pl)                           |
| accessControl.addMACToEndSystemGroup      | accessControl.addMACToBlacklist | 2     | 0            | whitelist a printer by adding its MAC to a group (dev, en)              |
| workflows.activeExecutions                | workflows.completedExecutions   | 2     | 0            | workflows currently executing (held-out, en)                            |

### E. multilingual-e5-small

| Expected                               | Got first                           | Count | Not in top 5 | Example question                                                         |
| -------------------------------------- | ----------------------------------- | ----- | ------------ | ------------------------------------------------------------------------ |
| network.device                         | accessControl.switchesForEngine     | 4     | 3            | szczegóły przełącznika o podanym adresie IP (dev, pl)                    |
| network.devices                        | network.discoveredDevices           | 3     | 2            | which devices are offline right now (dev, en)                            |
| accessControl.reauthenticate           | policy.unlockDomain                 | 3     | 0            | kick a client so it has to log in again (dev, en)                        |
| accessControl.enforcePreviewByEngineIp | accessControl.configuration         | 2     | 2            | preview what would change before pushing config to NAC engines (dev, en) |
| inventory.createArchive                | network.rediscoverDevices           | 2     | 2            | back up the configuration of a switch (dev, en)                          |
| network.device                         | administration.noAccessV1Credential | 2     | 2            | is 10.1.1.5 reachable (held-out, en)                                     |
| network.devicesBySiteLocation          | network.sites                       | 2     | 2            | all devices under site /World/Poland/Warsaw (held-out, en)               |
| accessControl.allPolicyMappingEntries  | policy.vlans                        | 2     | 2            | policy mappings between roles and VLANs (held-out, en)                   |
| accessControl.allDeviceTypes           | accessControl.engines               | 2     | 2            | types of devices NAC can recognize (held-out, en)                        |
| accessControl.version                  | accessControl.configuration         | 2     | 2            | NAC version (held-out, en)                                               |

### F. RRF (k=60) of B and E

| Expected                                  | Got first                           | Count | Not in top 5 | Example question                                          |
| ----------------------------------------- | ----------------------------------- | ----- | ------------ | --------------------------------------------------------- |
| network.siteByLocation                    | network.sites                       | 4     | 0            | details of site /World/Poland/Poznan (held-out, en)       |
| policy.roles                              | policy.role                         | 3     | 0            | roles defined in a policy domain (dev, en)                |
| accessControl.reauthenticate              | policy.unlockDomain                 | 3     | 0            | rozłącz klienta, żeby zalogował się ponownie (dev, pl)    |
| network.devices                           | network.discoveredDevices           | 2     | 2            | które urządzenia są teraz niedostępne (dev, pl)           |
| inventory.createArchive                   | network.modifySite                  | 2     | 2            | back up the configuration of a switch (dev, en)           |
| accessControl.addMACToBlacklist           | network.deleteDevices               | 2     | 2            | block a device from the network (dev, en)                 |
| network.device                            | administration.noAccessV1Credential | 2     | 2            | is 10.1.1.5 reachable (held-out, en)                      |
| accessControl.version                     | accessControl.engines               | 2     | 2            | NAC version (held-out, en)                                |
| accessControl.enforceAccessControlEngines | accessControl.createNacRule         | 2     | 2            | push the NAC configuration to the engines (held-out, en)  |
| network.configureDevice                   | administration.createDeviceProfiles | 2     | 2            | zapisz notatkę w polu adnotacji urządzenia (held-out, pl) |
