const categoryLabels = { platform: 'Platform', cli: 'CLI', premium: 'Premium' }

function splitBudgetName(name, email, knownProjects) {
  const match = /^(.*) \(([^()]+)\)$/.exec(name)
  if (match) {
    const [, base, suffix] = match
    const baseId = base.trim().toLowerCase()
    const category = suffix.trim().toLowerCase()
    if (!knownProjects.has(name.toLowerCase()) &&
      (baseId === email || knownProjects.has(baseId) || Object.hasOwn(categoryLabels, category))) {
      return { project: base.trim(), category, label: categoryLabels[category] || suffix.trim() }
    }
  }
  return { project: name, category: 'platform', label: 'Platform' }
}

export function organizeBudgets(rows, email, profiles) {
  email = email?.trim().toLowerCase()
  const projects = new Map()

  function getProject(name) {
    const id = name.toLowerCase()
    if (!projects.has(id)) {
      projects.set(id, { id, label: id === email ? 'Personal' : name, profiles: [], limits: [], isDefault: false })
    }
    return projects.get(id)
  }

  for (const { name, project } of profiles) getProject(project).profiles.push(name)

  const knownProjects = new Set(projects.keys())
  const entries = rows.flatMap(row => {
    const name = typeof row?.project_name === 'string' ? row.project_name.trim() : ''
    return name ? [{ row, name }] : []
  })
  for (const { name } of entries) {
    if (!/ \([^()]+\)$/.test(name)) knownProjects.add(name.toLowerCase())
  }

  for (const { row, name } of entries) {
    const { project: nameWithoutCategory, category, label } = splitBudgetName(name, email, knownProjects)
    const project = getProject(nameWithoutCategory)
    project.isDefault ||= row.is_default === true
    project.limits.push({
      id: String(project.limits.length),
      category,
      label,
      spending: Number.isFinite(row.current_spending) ? row.current_spending : null,
      limit: Number.isFinite(row.budget_limit) ? row.budget_limit : null,
      percentage: Number.isFinite(row.total) ? row.total : null,
      resetAt: typeof row.budget_reset_at === 'string' ? row.budget_reset_at : null,
      unavailable: row.spend_unavailable === true,
      shared: row.is_shared_limit === true
    })
  }

  return [...projects.values()].filter(project => project.limits.some(budget => budget.limit !== null))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.label.localeCompare(b.label))
}
