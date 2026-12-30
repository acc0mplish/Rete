import { loadIOSShareRoundtrip } from './ios-share-roundtrip.mjs'

export function loadIOSLifecycleReport(path) {
  const fixture = loadIOSShareRoundtrip(path)
  fixture.current.role = 'share'
  return fixture
}
