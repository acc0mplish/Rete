//! Role-scoped dependency closure and evaluation inputs (PRD-1 appendix H).
//!
//! Closure nodes are `(module, role)` pairs. Only dependencies whose
//! `for_role` matches the node role are considered. Build conditions exclude a
//! dependency from the closure; runtime conditions exclude it from start
//! without reporting `dependency_unavailable`. Active dependencies carry the
//! dependency's own judged decision into [`DependencyInput`].

use std::fmt;

use crate::decision::{Decision, DependencyCondition, DependencyInput};
use crate::manifest::{BuildWhen, ModuleId, ModuleManifest, Platform, Role, RuntimePath};

/// One node of the dependency closure graph.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ClosureNode {
    /// Module identifier.
    pub module: ModuleId,
    /// Role under which the module is evaluated.
    pub role: Role,
}

impl ClosureNode {
    /// Creates a closure node.
    pub fn new(module: impl Into<ModuleId>, role: Role) -> Self {
        Self {
            module: module.into(),
            role,
        }
    }
}

/// One dependency edge from a closure node to its target node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClosureEdge {
    /// Node declaring the dependency.
    pub from: ClosureNode,
    /// Target module and role.
    pub to: ClosureNode,
    /// Evaluated condition for this dependency.
    pub condition: DependencyCondition,
}

/// Transitive dependency closure rooted at one `(module, role)` node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DependencyClosure {
    /// Root node the closure was built for.
    pub root: ClosureNode,
    /// Root and active dependency nodes in discovery order.
    pub nodes: Vec<ClosureNode>,
    /// Dependency edges, including excluded build/runtime conditions.
    pub edges: Vec<ClosureEdge>,
}

impl DependencyClosure {
    /// Builds [`DependencyInput`] values for the dependencies of `from`.
    ///
    /// Active edges call `decision_of` with the target node. Excluded build
    /// and runtime edges produce excluded inputs without calling
    /// `decision_of`.
    pub fn inputs_for(
        &self,
        from: &ClosureNode,
        decision_of: &mut impl FnMut(&ClosureNode) -> Decision,
    ) -> Vec<DependencyInput> {
        self.edges
            .iter()
            .filter(|edge| &edge.from == from)
            .map(|edge| match edge.condition {
                DependencyCondition::Active => DependencyInput {
                    module: edge.to.module.clone(),
                    condition: DependencyCondition::Active,
                    decision: decision_of(&edge.to),
                },
                DependencyCondition::ExcludedByBuildCondition => {
                    DependencyInput::excluded_by_build(edge.to.module.clone())
                }
                DependencyCondition::ExcludedByRuntimeCondition => {
                    DependencyInput::excluded_by_runtime(edge.to.module.clone())
                }
            })
            .collect()
    }

    /// Builds [`DependencyInput`] values for the root node.
    pub fn root_inputs(
        &self,
        decision_of: &mut impl FnMut(&ClosureNode) -> Decision,
    ) -> Vec<DependencyInput> {
        self.inputs_for(&self.root, decision_of)
    }
}

/// Failure while building a dependency closure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClosureError {
    /// A manifest needed by the closure is missing.
    ManifestNotFound(ModuleId),
}

impl fmt::Display for ClosureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ClosureError::ManifestNotFound(module) => {
                write!(f, "manifest not found for module {module}")
            }
        }
    }
}

impl std::error::Error for ClosureError {}

/// Builds the transitive dependency closure for `(root_module, root_role)`.
///
/// Build conditions (`build_when.platforms` and `build_when.roles`, combined
/// with AND) are evaluated first. Only dependencies whose build condition
/// holds are traversed; a false runtime condition records
/// [`DependencyCondition::ExcludedByRuntimeCondition`] and does not traverse
/// the target.
pub fn build_dependency_closure(
    manifests: &[ModuleManifest],
    root_module: impl Into<ModuleId>,
    root_role: Role,
    platform: Platform,
    runtime_paths: &[RuntimePath],
) -> Result<DependencyClosure, ClosureError> {
    let root = ClosureNode::new(root_module, root_role);
    let mut closure = DependencyClosure {
        root: root.clone(),
        nodes: Vec::new(),
        edges: Vec::new(),
    };
    let mut visited = Vec::new();
    visit(
        &root,
        manifests,
        platform,
        runtime_paths,
        &mut closure,
        &mut visited,
    )?;
    Ok(closure)
}

fn visit(
    node: &ClosureNode,
    manifests: &[ModuleManifest],
    platform: Platform,
    runtime_paths: &[RuntimePath],
    closure: &mut DependencyClosure,
    visited: &mut Vec<ClosureNode>,
) -> Result<(), ClosureError> {
    if visited.contains(node) {
        return Ok(());
    }
    visited.push(node.clone());
    closure.nodes.push(node.clone());

    let manifest = find_manifest(manifests, &node.module)?;
    for dependency in &manifest.depends_on {
        if dependency.for_role != node.role {
            continue;
        }
        let to = ClosureNode::new(dependency.module.clone(), dependency.target_role);
        let condition = dependency_condition(
            &dependency.build_when,
            dependency.runtime_when,
            node.role,
            platform,
            runtime_paths,
        );
        closure.edges.push(ClosureEdge {
            from: node.clone(),
            to: to.clone(),
            condition,
        });
        if condition == DependencyCondition::Active {
            visit(&to, manifests, platform, runtime_paths, closure, visited)?;
        }
    }
    Ok(())
}

fn find_manifest<'a>(
    manifests: &'a [ModuleManifest],
    module: &ModuleId,
) -> Result<&'a ModuleManifest, ClosureError> {
    manifests
        .iter()
        .find(|manifest| &manifest.id == module)
        .ok_or_else(|| ClosureError::ManifestNotFound(module.clone()))
}

fn dependency_condition(
    build_when: &BuildWhen,
    runtime_when: Option<RuntimePath>,
    role: Role,
    platform: Platform,
    runtime_paths: &[RuntimePath],
) -> DependencyCondition {
    let platform_ok = build_when.platforms.is_empty() || build_when.platforms.contains(&platform);
    let role_ok = build_when.roles.is_empty() || build_when.roles.contains(&role);
    if !(platform_ok && role_ok) {
        return DependencyCondition::ExcludedByBuildCondition;
    }
    match runtime_when {
        Some(path) if !runtime_paths.contains(&path) => {
            DependencyCondition::ExcludedByRuntimeCondition
        }
        _ => DependencyCondition::Active,
    }
}
