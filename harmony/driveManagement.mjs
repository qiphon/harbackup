// Baidu accepts paths for mutations. Validate both sides before looking up
// the current remote identity. Never let a malformed action become a delete.
const validPart = name => typeof name === 'string' && name && name !== '.' && name !== '..' &&
  !/[\\/\x00-\x1f\x7f-\x9f]/.test(name)
const directory = path => path === '/' || (typeof path === 'string' && path.startsWith('/') &&
  path.slice(1).split('/').every(validPart))
const newName = name => validPart(name) && name === name.trim() && !/[:*?"<>|]/.test(name) &&
  new TextEncoder().encode(name).length <= 255

export function mutation(request) {
  const {directory:dir, action, name, folder, destination:dest} = request || {}
  if (!directory(dir) || !validPart(name)) throw '目录或名称无效。'
  const path = (dir === '/' ? '' : dir) + '/' + name
  if (action === 'mkdir' && newName(name)) return {action,path}
  if (!['rename','copy','move'].includes(action) || typeof folder !== 'boolean') throw '网盘操作无效。'
  const newname = action === 'move' ? name : request.newName
  if (newname !== name && !newName(newname)) throw '请输入有效的名称。'
  const target = action === 'rename' ? dir : dest
  if (!directory(target) || (dir === target && newname === name)) throw '请选择其他位置或更改名称。'
  if (folder && (target === path || target.startsWith(path + '/'))) throw '不能选择自身或其子目录。'
  return {action, entry:action === 'rename' ? {path,newname} : {path,dest,newname}}
}
