/**
 * NBI queries that `run_query` may send. An explicit list, because "is a query"
 * does not mean "changes nothing" in XIQ-SE. Anything not listed is refused,
 * including queries added by newer XIQ-SE versions until someone reviews them.
 *
 * Deliberately missing (docs/DESIGN.md §4): most of `policy`, which opens and
 * caches a domain on the server, and `accessControl.canConnectStart` (unclear).
 */
const ALLOWED: Record<string, string> = {
  accessControl: `
    AAAConfiguration allDeviceTypes allEndSystemMacs allEndSystemsAsProperties allEngineGroups
    allGroupInfos allGroupNames allGroups allLocalUsers allMacLocks allNacPortals allNacProfiles
    allNacZones allPolicyMappingEntries allSwitches applianceDataForNacEngines azureAD azureADs
    configuration endSystemAndHrByMac endSystemByIp endSystemByMac endSystemCategoryGroup
    endSystemCategoryGroupNames endSystemGroupEntries endSystemGroups endSystemInGroups
    endSystemInfoArrByMac endSystemInfoByMac endSystems endSystemsByMac endSystemsForEngineGroup
    endSystemsForEngines enforcePreviewByEngineIp enforcePreviewForAllEngines engine engineGroup
    engines enginesForGroup extendedEndSystemArrByMac extendedEndSystemByMac getNacProfilesByNames
    group groupCategory groupInfoByName groupInfosSupportingAddEndSystem groupNamesByType
    ldapConfigs ldapConfiguration localUser locationCategoryGroup locationCategoryGroupNames
    macLock macLocksWithMacs nacEngineStatistics nacRules policyMappingEntry radiusServer
    radiusServers registeredDevicesByMacAddress registeredDevicesByUsername
    registeredUsersByMacAddress registeredUsersByUsername registrationGroupNames
    registrationGroupNamesByMac switch switchesForEngine switchesForEngineGroup timeCategoryGroup
    timeCategoryGroupNames userCategoryGroup userCategoryGroupNames userGroupEntries userGroups
    version`,
  administration: `
    adminUserGroup autoUserGroup credential defaultProfile defaultV1Credential defaultV3Credential
    deviceProfile deviceProfileForSite fabricmgrModifiable noAccessV1Credential profileByName
    profiles serverInfo userConnections userGroup userGroups users`,
  inventory: `archives`,
  network: `
    allServiceDefinitions allTopologies device deviceBySerialNumber deviceVlans devices
    devicesBySiteLocation discoveredDevices serviceDefinition siteByLocation siteTree sites topology`,
  policy: `domainNameByIp domainNames wellKnownAppGroups wellKnowns`,
  workflows: `activeExecutions allWorkflows completedExecutions execution workflow`,
};

const OPERATIONS = new Set(
  Object.entries(ALLOWED).flatMap(([area, names]) =>
    names
      .trim()
      .split(/\s+/)
      .map((name) => `${area}.${name}`),
  ),
);

/** `operation` is `<area>.<field>`, e.g. "network.devices". */
export function isAllowedQuery(operation: string): boolean {
  return OPERATIONS.has(operation);
}
