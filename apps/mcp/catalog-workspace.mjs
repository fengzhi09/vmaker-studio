import {
  objectSchema, uuid, revisionField, confirmField, workspaceItem, project, READ, WRITE, OVERWRITE,
} from './catalog-schemas.mjs';

const empty = objectSchema('本工具无输入参数', {});

function requireConfirm(args, label) {
  if (args.confirm !== true) throw new Error('删除' + label + '必须显式传入 confirm: true');
}

export const workspaceCatalog = [
  {
    name: 'vmaker_workspace_list_all',
    description: '列出本机项目分组（工作区容器）。无输入参数。返回 {revision, items:[{id,name,description?,createdAt?}]}。',
    inputSchema: empty,
    annotations: READ,
    run: (args, ctx) => ctx.rpc('workspace.list.all', {}),
  },
  {
    name: 'vmaker_workspace_save_one',
    description: '新建或按 item.id 覆盖保存项目分组。必填 revision（取自 workspace.list.all）与 item。返回更新后的 {revision, items}。覆盖已有 id 会替换原条目；同系列同名会拒绝（DUPLICATE）。',
    inputSchema: objectSchema('保存项目分组参数', {
      revision: revisionField(),
      item: workspaceItem,
    }, ['revision', 'item']),
    annotations: OVERWRITE,
    run: (args, ctx) => ctx.rpc('workspace.save.one', { revision: args.revision, item: args.item }),
  },
  {
    name: 'vmaker_workspace_delete_one',
    description: '删除项目分组（不可恢复；不会删除该分组下的视频工程文件）。必填 revision、id（UUID，取自 workspace.list.all）与 confirm:true。返回更新后的 {revision, items}。',
    inputSchema: objectSchema('删除项目分组参数', {
      revision: revisionField(),
      id: uuid('要删除的分组 UUID'),
      confirm: confirmField(),
    }, ['revision', 'id', 'confirm']),
    annotations: OVERWRITE,
    run: (args, ctx) => {
      requireConfirm(args, '项目分组');
      return ctx.rpc('workspace.delete.one', { revision: args.revision, id: args.id });
    },
  },
];

export const projectCatalog = [
  {
    name: 'vmaker_project_list_all',
    description: '列出本机视频工程摘要。可选 detailed:true 返回详细摘要。默认返回 [{id,name,revision}]；detailed 为 true 时每项还含 series?、shotCount、voicedCount、updatedAt。',
    inputSchema: objectSchema('工程列表参数', {
      detailed: { type: 'boolean', description: '为 true 时返回含镜头数/配音完成数/更新时间的详细摘要' },
    }),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('project.list.all', args.detailed === true ? { detailed: true } : {}),
  },
  {
    name: 'vmaker_project_get_one',
    description: '读取完整视频工程 JSON（ProjectSchema）。必填 id（UUID，取自 project.list.all）。返回完整工程对象（shots、sounds 等）。',
    inputSchema: objectSchema('读取工程参数', {
      id: uuid('工程 UUID'),
    }, ['id']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('project.get.one', { id: args.id }),
  },
  {
    name: 'vmaker_project_import_check',
    description: '导入前检查工程（只读，不落盘）：校验 ProjectSchema、是否重名、缺失的本机媒体。必填 project（完整工程对象，取自 project.get.one、demo.get.one 或待导入 JSON）。返回 {duplicate, suggestedName, existingNames, missing:[{kind,id,...}]}。',
    inputSchema: objectSchema('导入检查参数', {
      project,
    }, ['project']),
    annotations: READ,
    run: (args, ctx) => ctx.rpc('project.import.check', { project: args.project }),
  },
  {
    name: 'vmaker_project_save_one',
    description: '保存视频工程（新建或按乐观锁更新）。必填 project（完整 ProjectSchema，取自 project.get.one 或 demo.get.one）：新建时 revision 必须为 0，更新时必须等于当前 revision，否则会 CONFLICT；同 id 保存会覆盖原工程内容，请先读取最新版本。返回已保存的工程对象。',
    inputSchema: objectSchema('保存工程参数', {
      project,
    }, ['project']),
    annotations: OVERWRITE,
    run: (args, ctx) => ctx.rpc('project.save.one', { project: args.project }),
  },
  {
    name: 'vmaker_project_delete_one',
    description: '删除视频工程（不可恢复）。必填 id（UUID，取自 project.list.all）与 confirm:true。返回 {deleted:true, id}。',
    inputSchema: objectSchema('删除工程参数', {
      id: uuid('要删除的工程 UUID'),
      confirm: confirmField(),
    }, ['id', 'confirm']),
    annotations: OVERWRITE,
    run: (args, ctx) => {
      requireConfirm(args, '视频工程');
      return ctx.rpc('project.delete.one', { id: args.id });
    },
  },
];

export const demoCatalog = [
  {
    name: 'vmaker_demo_list_all',
    description: '列出内置示例工程摘要（首次访问会把示例媒体复制到本机媒体目录）。无输入参数。返回数组，每项 {id,name,series,badge,summary,coverId,shotCount,durationSec}。',
    inputSchema: empty,
    annotations: WRITE,
    run: (args, ctx) => ctx.rpc('demo.list.all', {}),
  },
  {
    name: 'vmaker_demo_get_one',
    description: '读取指定内置示例工程的完整 ProjectSchema 对象。必填 id（UUID，取自 demo.list.all）。返回工程对象；可先经 vmaker_project_import_check 检查，再用 vmaker_project_save_one 保存为自有工程。',
    inputSchema: objectSchema('读取示例工程参数', {
      id: uuid('示例工程 UUID（取自 demo.list.all）'),
    }, ['id']),
    annotations: WRITE,
    run: (args, ctx) => ctx.rpc('demo.get.one', { id: args.id }),
  },
];
