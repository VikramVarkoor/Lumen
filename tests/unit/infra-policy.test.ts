import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { loadTemplate, resources, ofType } from '../helpers/cfn'

// The AWS templates are the place where a careless edit costs money or opens a door. These tests turn the rules we
// agreed into checks that run on every test run, before anything is ever created in AWS.
const app = loadTemplate('infra/lumen-stack.yaml')
const infraFile = (f: string) => readFileSync(join(__dirname, '..', '..', 'infra', f), 'utf8')
const budget = JSON.parse(infraFile('budget.json'))
const budgetAlerts = JSON.parse(infraFile('budget-alerts.json'))
const appText = readFileSync(join(__dirname, '..', '..', 'infra', 'lumen-stack.yaml'), 'utf8')

describe('what is allowed to exist (cost)', () => {
  const ALLOWED = [
    'AWS::IAM::OIDCProvider', 'AWS::IAM::Role', 'AWS::IAM::InstanceProfile', 'AWS::ECR::Repository', 'AWS::EC2::SecurityGroup',
    'AWS::EC2::Instance', 'AWS::EC2::EIP', 'AWS::SSM::Document', 'AWS::CloudFront::OriginRequestPolicy',
    'AWS::CloudFront::ResponseHeadersPolicy', 'AWS::CloudFront::Distribution',
  ]
  it('the app stack contains only reviewed resource types: adding anything else fails this test until it is reviewed', () => {
    const types = [...new Set(resources(app).map(([, r]) => r.Type))].sort()
    expect(types).toEqual([...ALLOWED].sort())
  })
  it.each([
    'AWS::SecretsManager::Secret', 'AWS::EC2::NatGateway', 'AWS::ElasticLoadBalancingV2::LoadBalancer', 'AWS::WAFv2::WebACL',
    'AWS::RDS::DBInstance', 'AWS::ElastiCache::CacheCluster', 'AWS::KMS::Key', 'AWS::Logs::LogGroup', 'AWS::ECS::Cluster', 'AWS::EC2::VPCEndpoint',
  ])('has no %s (it costs money outside the free plan)', (type) => {
    expect(ofType(app, type)).toHaveLength(0)
  })
  it('only free-plan-eligible instance types can be chosen, on an x86 image', () => {
    expect(app.Parameters.InstanceType.AllowedValues.sort()).toEqual(['t3.micro', 't3.small'])
    expect(app.Parameters.AmiId.Default).toContain('x86_64')
  })
  it('one small encrypted disk', () => {
    const [, inst] = ofType(app, 'AWS::EC2::Instance')[0]
    expect(app.Parameters.VolumeGiB.MaxValue).toBeLessThanOrEqual(30)
    expect(inst.Properties.BlockDeviceMappings[0].Ebs.Encrypted).toBe(true)
    expect(inst.Properties.BlockDeviceMappings[0].Ebs.VolumeType).toBe('gp3')
  })
  it('detailed monitoring (extra cost) is off', () => {
    expect(ofType(app, 'AWS::EC2::Instance')[0][1].Properties.Monitoring).toBe(false)
  })
  it('the budget has a small amount and emails at 50, 80, 100 and forecast 100', () => {
    expect(budget.BudgetType).toBe('COST')
    expect(budget.TimeUnit).toBe('MONTHLY')
    expect(Number(budget.BudgetLimit.Amount)).toBeLessThanOrEqual(50)
    const n = budgetAlerts.map((x: any) => `${x.Notification.NotificationType}:${x.Notification.Threshold}`)
    expect(n.sort()).toEqual(['ACTUAL:100', 'ACTUAL:50', 'ACTUAL:80', 'FORECASTED:100'])
    for (const x of budgetAlerts) expect(x.Subscribers).toEqual([{ SubscriptionType: 'EMAIL', Address: '__ALERT_EMAIL__' }])
  })
  it('the budget counts cost BEFORE credits, otherwise a credit-paid account reads $0 and never alerts', () => {
    expect(budget.CostTypes).toEqual({ IncludeCredit: false, IncludeRefund: false })
  })
  it('bootstrap refuses to create the app stack until the budget exists', () => {
    const sh = infraFile('bootstrap.sh')
    const stack = sh.slice(sh.indexOf('cmd_stack() {'))
    expect(stack.indexOf('budget_exists || {')).toBeGreaterThan(-1)
    expect(stack.indexOf('budget_exists || {')).toBeLessThan(stack.indexOf('cloudformation deploy'))
  })
  it('no property in a template is empty (an unquoted comma inside { } silently creates one, and AWS rejects it)', () => {
    const empty: string[] = []
    const walk = (v: unknown, path: string) => {
      if (v === null) empty.push(path)
      else if (typeof v === 'object') for (const [k, x] of Object.entries(v as object)) walk(x, `${path}/${k}`)
    }
    walk(app, '')
    expect(empty).toEqual([])
  })
  it('every taggable resource is tagged Project=lumen, so teardown can find it', () => {
    for (const [name, r] of resources(app)) {
      if (['AWS::CloudFront::OriginRequestPolicy', 'AWS::CloudFront::ResponseHeadersPolicy', 'AWS::IAM::InstanceProfile', 'AWS::SSM::Document'].includes(r.Type) && !r.Properties.Tags) continue
      const tags = r.Properties.Tags ?? []
      expect(tags.some((t: any) => t.Key === 'Project' && t.Value === 'lumen'), `${name} is not tagged Project=lumen`).toBe(true)
    }
  })
})

describe('the network', () => {
  const [, sg] = ofType(app, 'AWS::EC2::SecurityGroup')[0]
  it('nothing is open to the internet inbound: the only rule is port 80 from the CloudFront prefix list', () => {
    const rules = sg.Properties.SecurityGroupIngress
    expect(rules).toHaveLength(1)
    expect(rules[0]).toMatchObject({ IpProtocol: 'tcp', FromPort: 80, ToPort: 80 })
    expect(rules[0].SourcePrefixListId).toBeTruthy()
    expect(rules[0].CidrIp).toBeUndefined()
    expect(rules[0].CidrIpv6).toBeUndefined()
  })
  it('there is no SSH: no port 22 rule and no key pair on the instance', () => {
    expect(JSON.stringify(sg.Properties)).not.toMatch(/"(From|To)Port":\s*22\b/)
    expect(ofType(app, 'AWS::EC2::Instance')[0][1].Properties.KeyName).toBeUndefined()
  })
  it('outbound is HTTPS only', () => {
    expect(sg.Properties.SecurityGroupEgress).toHaveLength(1)
    expect(sg.Properties.SecurityGroupEgress[0]).toMatchObject({ IpProtocol: 'tcp', FromPort: 443, ToPort: 443 })
  })
  it('Redis has no way in: the only inbound rule is port 80, and nothing mentions 6379', () => {
    expect(appText).not.toMatch(/6379/)
  })
})

describe('the instance', () => {
  const [, inst] = ofType(app, 'AWS::EC2::Instance')[0]
  it('requires IMDSv2 and a hop limit of 1 (a container cannot read the instance credentials)', () => {
    expect(inst.Properties.MetadataOptions).toMatchObject({ HttpTokens: 'required', HttpPutResponseHopLimit: 1 })
  })
  it('is reached through Systems Manager, so its role has the managed SSM policy and nothing broader', () => {
    const [, role] = ofType(app, 'AWS::IAM::Role').find(([n]) => n === 'InstanceRole')!
    expect(role.Properties.ManagedPolicyArns).toEqual(['arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore'])
  })
  it('the Docker Compose binary it installs is checked against a pinned SHA-256 before it is made executable', () => {
    const ud = JSON.stringify(inst.Properties.UserData)
    expect(ud).toMatch(/sha256sum -c -/)
    expect(ud).toMatch(/[0-9a-f]{64}\s+\/usr\/local\/lib\/docker\/cli-plugins\/docker-compose/)
    expect(ud.indexOf('sha256sum')).toBeLessThan(ud.indexOf('chmod +x'))
  })
  it('the startup script does not pipe a download into a shell', () => {
    expect(JSON.stringify(inst.Properties.UserData)).not.toMatch(/\|\s*(ba)?sh\b/)
  })
})

describe('permissions (least privilege)', () => {
  const statements = (role: any) => role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement)
  const roles = Object.fromEntries(ofType(app, 'AWS::IAM::Role').map(([n, r]) => [n, r]))
  const actions = (role: any) => statements(role).flatMap((s: any) => (Array.isArray(s.Action) ? s.Action : [s.Action]))

  it.each(['BuildRole', 'DeployRole', 'InstanceRole'])('%s has no wildcard action and grants no IAM, S3, EC2-launch or admin power', (name) => {
    for (const a of actions(roles[name])) {
      expect(a).not.toBe('*')
      expect(a).not.toMatch(/^\w+:\*$/)
      expect(a).not.toMatch(/^iam:|^s3:|^ec2:RunInstances|^sts:AssumeRole$|^organizations:/)
    }
    expect(JSON.stringify(roles[name])).not.toMatch(/AdministratorAccess|PowerUserAccess/)
  })
  it('a wildcard resource is used only where AWS offers no narrower one', () => {
    const wildcardOk = new Set(['ecr:GetAuthorizationToken', 'ssm:GetCommandInvocation', 'ssm:ListCommandInvocations', 'kms:Decrypt'])
    for (const name of ['BuildRole', 'DeployRole', 'InstanceRole']) {
      for (const s of statements(roles[name])) {
        if (s.Resource !== '*') continue
        for (const a of Array.isArray(s.Action) ? s.Action : [s.Action]) expect(wildcardOk.has(a), `${name}: ${a} on *`).toBe(true)
        if (s.Action === 'kms:Decrypt') expect(JSON.stringify(s.Condition)).toContain('kms:ViaService') // only via Parameter Store
      }
    }
  })
  it('the build role can only push images; it cannot touch Systems Manager', () => {
    expect(actions(roles.BuildRole).filter((a: string) => a.startsWith('ssm:'))).toEqual([])
    expect(actions(roles.BuildRole)).toContain('ecr:PutImage')
    expect(actions(roles.BuildRole)).not.toContain('ecr:BatchDeleteImage')
  })
  it('the deploy role can only run commands (on the one document and the tagged instance); it cannot touch images', () => {
    expect(actions(roles.DeployRole).filter((a: string) => a.startsWith('ecr:'))).toEqual([])
    const send = statements(roles.DeployRole).filter((s: any) => s.Action === 'ssm:SendCommand')
    expect(send).toHaveLength(2)
    expect(JSON.stringify(send)).toContain('document/lumen-deploy')
    expect(JSON.stringify(send)).toContain('ssm:resourceTag/Project')
  })
  it('the instance can read only the /lumen/ settings, and pull only from the one repository', () => {
    const s = statements(roles.InstanceRole)
    expect(JSON.stringify(s.find((x: any) => String(x.Action).includes('ssm:GetParametersByPath')).Resource)).toContain('parameter/lumen/*')
    expect(JSON.stringify(s.filter((x: any) => String(x.Action).includes('ecr:BatchGetImage')))).toContain('Repository')
    expect(actions(roles.InstanceRole)).not.toContain('ssm:PutParameter')
  })
})

describe('GitHub to AWS (OIDC): who may assume the roles', () => {
  const trust = (name: string) => ofType(app, 'AWS::IAM::Role').find(([n]) => n === name)![1].Properties.AssumeRolePolicyDocument.Statement[0]
  it.each(['BuildRole', 'DeployRole'])('%s can only be assumed by a GitHub token for this repository, this audience and this workflow file', (name) => {
    const t = trust(name)
    expect(t.Action).toBe('sts:AssumeRoleWithWebIdentity')
    const c = t.Condition.StringEquals
    expect(c['token.actions.githubusercontent.com:aud']).toBe('sts.amazonaws.com')
    expect(JSON.stringify(c['token.actions.githubusercontent.com:sub'])).toContain('repo:${GitHubOwner}/${GitHubRepo}:')
    expect(JSON.stringify(c['token.actions.githubusercontent.com:job_workflow_ref'])).toContain('/.github/workflows/deploy.yml@refs/heads/main')
    expect(JSON.stringify(t)).not.toMatch(/StringLike|"\*"/) // no wildcard match on who may assume it
    expect(JSON.stringify(c['token.actions.githubusercontent.com:sub'])).not.toMatch(/\*/)
  })
  it('the build role needs main; the deploy role needs the "production" environment', () => {
    expect(JSON.stringify(trust('BuildRole').Condition)).toContain('ref:refs/heads/main')
    expect(JSON.stringify(trust('DeployRole').Condition)).toContain('environment:production')
  })
  it('no role can be assumed by an AWS account or by a service other than the instance', () => {
    for (const [name, r] of ofType(app, 'AWS::IAM::Role')) {
      const p = r.Properties.AssumeRolePolicyDocument.Statement[0].Principal
      expect(Object.keys(p), name).toHaveLength(1)
      expect(Object.keys(p)[0] === 'Federated' || p.Service === 'ec2.amazonaws.com', name).toBe(true)
    }
  })
  it('there are no access keys anywhere in the templates', () => {
    expect(appText).not.toMatch(/AWS::IAM::AccessKey|AccessKeyId|SecretAccessKey|AKIA[0-9A-Z]{16}/)
  })
})

describe('images', () => {
  const [, repo] = ofType(app, 'AWS::ECR::Repository')[0]
  it('tags are immutable, images are scanned on push, and old ones expire', () => {
    expect(repo.Properties.ImageTagMutability).toBe('IMMUTABLE')
    expect(repo.Properties.ImageScanningConfiguration.ScanOnPush).toBe(true)
    const rule = JSON.parse(repo.Properties.LifecyclePolicy.LifecyclePolicyText).rules[0]
    expect(rule.selection.countNumber).toBeGreaterThanOrEqual(3) // live, previous, and a spare to roll back to
  })
  it('deleting the stack deletes the images too (no leftover storage)', () => {
    expect(repo.Properties.EmptyOnDelete).toBe(true)
    expect(repo.DeletionPolicy).toBe('Delete')
  })
})

describe('HTTPS in front', () => {
  const [, dist] = ofType(app, 'AWS::CloudFront::Distribution')[0]
  const cfg = dist.Properties.DistributionConfig
  it('redirects to HTTPS and never caches the app itself', () => {
    expect(cfg.DefaultCacheBehavior.ViewerProtocolPolicy).toBe('redirect-to-https')
    expect(cfg.DefaultCacheBehavior.CachePolicyId).toBe('4135ea2d-6df8-44a3-9df3-4b5a84be39ad') // AWS "CachingDisabled"
  })
  it('does not compress the app responses (a streamed answer must go out as it is produced)', () => {
    expect(cfg.DefaultCacheBehavior.Compress).toBe(false)
  })
  it('only the built static files are cached', () => {
    expect(cfg.CacheBehaviors.map((b: any) => b.PathPattern)).toEqual(['/_next/static/*'])
    expect(cfg.CacheBehaviors[0].AllowedMethods).toEqual(['GET', 'HEAD'])
  })
  it('adds the origin secret header, so a request that skips CloudFront is refused by nginx', () => {
    const h = cfg.Origins[0].OriginCustomHeaders[0]
    expect(h.HeaderName).toBe('X-Origin-Verify')
    expect(h.HeaderValue).toEqual({ Ref: 'OriginVerifySecret' })
    expect(app.Parameters.OriginVerifySecret.NoEcho).toBe(true)
    expect(app.Parameters.OriginVerifySecret.MinLength).toBeGreaterThanOrEqual(32)
  })
  it('the hop from CloudFront to the instance is plain HTTP on port 80 (limited by the security group and the secret header)', () => {
    expect(cfg.Origins[0].CustomOriginConfig).toMatchObject({ HTTPPort: 80, OriginProtocolPolicy: 'http-only' })
  })
  it('sends HSTS and the other security headers from the edge too', () => {
    const [, p] = ofType(app, 'AWS::CloudFront::ResponseHeadersPolicy')[0]
    const sec = p.Properties.ResponseHeadersPolicyConfig.SecurityHeadersConfig
    expect(sec.StrictTransportSecurity.AccessControlMaxAgeSec).toBeGreaterThanOrEqual(31536000)
    expect(sec.ContentTypeOptions).toBeDefined()
    expect(sec.FrameOptions.FrameOption).toBe('DENY')
  })
  it('forwards no cookies (the app sets none)', () => {
    const [, p] = ofType(app, 'AWS::CloudFront::OriginRequestPolicy')[0]
    expect(p.Properties.OriginRequestPolicyConfig.CookiesConfig.CookieBehavior).toBe('none')
  })
})

describe('the deploy document', () => {
  const [, doc] = ofType(app, 'AWS::SSM::Document')[0]
  const c = doc.Properties.Content
  it('accepts only a 40-character commit hash as the version, and only deploy or rollback as the mode', () => {
    expect(c.parameters.ImageTag.allowedPattern).toBe('^[a-f0-9]{40}$')
    expect(c.parameters.Mode.allowedValues).toEqual(['deploy', 'rollback'])
  })
  it('fetches the deploy scripts from the repository at that exact commit, not from a branch', () => {
    const dl = c.mainSteps[0]
    expect(dl.action).toBe('aws:downloadContent')
    expect(JSON.stringify(dl.inputs.sourceInfo)).toContain('commitID:{{ ImageTag }}')
    expect(JSON.stringify(dl.inputs.sourceInfo)).not.toMatch(/branch/)
  })
  it('the version is passed to the script as an argument that was validated, never evaluated', () => {
    const lines = c.mainSteps[1].inputs.runCommand.map((l: any) => JSON.stringify(l)).join('\n')
    expect(lines).toContain('deploy.sh deploy {{ ImageTag }}')
    expect(lines).not.toMatch(/eval|`/)
  })
})

describe('no hard-coded identity', () => {
  it('the templates contain no account number, access key or secret value', () => {
    expect(appText).not.toMatch(/\b\d{12}\b/)
    expect(infraFile('budget.json') + infraFile('budget-alerts.json')).not.toMatch(/\b\d{12}\b|@(?!_)[a-z0-9.-]+\.[a-z]{2,}/i)
  })
})
