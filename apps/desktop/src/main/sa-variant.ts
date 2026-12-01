/** The stable name is also the existing Electron profile and Keychain identity. */
export function saDisplayName(runtimeName: string): string | undefined {
  return runtimeName === "DeskFleet Workspace Agent" ? "DeskFleet SA" : undefined
}
