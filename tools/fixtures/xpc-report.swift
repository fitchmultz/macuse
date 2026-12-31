import Foundation

func emitSheetReport(_ report: [String: Any]) throws {
  var data = try JSONSerialization.data(withJSONObject: report)
  data.append(10)
  try FileHandle.standardOutput.write(contentsOf: data)
}
