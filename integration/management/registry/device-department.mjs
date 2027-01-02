const control = /[\u0000-\u001f\u007f-\u009f]/

function validLabel(label) {
  return typeof label === 'string' && label.length >= 1 && label.length <= 96 &&
    label === label.trim() && !control.test(label)
}

export function validDeviceDepartment(value, validId) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  const keys = Reflect.ownKeys(value)
  if (keys.length !== 2 || !keys.includes('id') || !keys.includes('label')) return false
  return validId(value.id) && value.id !== 'unassigned' && validLabel(value.label)
}

export function validDeviceDepartments(devices, validId) {
  if (!Array.isArray(devices)) return false
  const labels = new Map()
  for (const device of devices) {
    if (device === null || typeof device !== 'object' || Array.isArray(device)) return false
    if (!Object.hasOwn(device, 'department')) continue
    const department = device.department
    if (!validDeviceDepartment(department, validId)) return false
    if (labels.has(department.id) && labels.get(department.id) !== department.label) return false
    labels.set(department.id, department.label)
  }
  return true
}

export function indexDeviceDepartments(devices) {
  const departments = new Map()
  for (const device of devices) {
    if (!Object.hasOwn(device, 'department')) continue
    const { id, label } = device.department
    departments.set(device.id, Object.freeze({ id, label }))
  }
  return departments
}
