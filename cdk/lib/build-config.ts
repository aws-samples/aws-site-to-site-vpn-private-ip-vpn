import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

// Typed, validated view of config/<name>.yaml.
// Every value is checked here, before any stack is built, so a bad CIDR or ASN
// fails `cdk synth` with a message that names the offending field.

export interface Config {
  readonly AppName: string;
  readonly Parameters: Parameters;
  readonly ASNNumbers: ASNNumbers;
  readonly VPCA: VPCConfig;
  readonly VPCB: VPCConfig;
}

export interface Parameters {
  /** Transit Gateway CIDR: source of the VPN's private outside (tunnel) IPs. */
  readonly TGWCIDR: string;
  /** Prefixes announced to on premises over Direct Connect. Default: the TGW CIDR only. */
  readonly DXPrefixes: string[];
  /** Private IP of the on-premises VPN device (customer gateway). */
  readonly CGWIP: string;
  /** On-premises ranges allowed to reach the test instances (ICMP echo). */
  readonly OnPremisesCidrs: string[];
}

export interface ASNNumbers {
  readonly AmazonSideDXGW: number;
  readonly AmazonSideTGW: number;
  readonly CustomerSide: number;
}

export interface VPCConfig {
  readonly CIDR: string;
}

// ---------------------------------------------------------------------------
// IPv4 helpers (no dependency; enough for validation)

interface Cidr {
  readonly text: string;
  readonly network: number;
  readonly prefix: number;
}

export function parseIPv4(text: string, field: string): number {
  const parts = text.split('.');
  if (parts.length !== 4) {
    throw new Error(`${field}: '${text}' is not an IPv4 address`);
  }
  return parts.reduce((acc, part) => {
    // No leading zeros: EC2 rejects '010.100.0.1' and some parsers read it as octal.
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) {
      throw new Error(`${field}: '${text}' is not an IPv4 address (four decimal octets 0-255, no leading zeros)`);
    }
    return acc * 256 + Number(part);
  }, 0);
}

export function parseCidr(text: string, field: string): Cidr {
  const match = /^([0-9.]+)\/(\d{1,2})$/.exec(text);
  if (!match) {
    throw new Error(`${field}: '${text}' is not an IPv4 CIDR (a.b.c.d/n)`);
  }
  let address: number;
  try {
    address = parseIPv4(match[1], field);
  } catch {
    throw new Error(`${field}: '${text}' is not an IPv4 CIDR (a.b.c.d/n)`);
  }
  const prefix = Number(match[2]);
  if (prefix > 32) {
    throw new Error(`${field}: '${text}' has a prefix length over 32`);
  }
  const network = maskAddress(address, prefix);
  if (network !== address) {
    throw new Error(`${field}: '${text}' has host bits set; use ${formatIPv4(network)}/${prefix}`);
  }
  return { text, network, prefix };
}

function maskAddress(address: number, prefix: number): number {
  if (prefix === 0) return 0;
  // >>> 0 keeps the result an unsigned 32-bit number.
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (address & mask) >>> 0;
}

function formatIPv4(address: number): string {
  return [24, 16, 8, 0].map((shift) => (address >>> shift) & 255).join('.');
}

function broadcastAddress(cidr: Cidr): number {
  if (cidr.prefix === 0) return 0xffffffff;
  return (cidr.network | (0xffffffff >>> cidr.prefix)) >>> 0;
}

export function cidrContains(cidr: Cidr, address: number): boolean {
  return maskAddress(address, cidr.prefix) === cidr.network;
}

export function cidrsOverlap(a: Cidr, b: Cidr): boolean {
  const shorter = Math.min(a.prefix, b.prefix);
  return maskAddress(a.network, shorter) === maskAddress(b.network, shorter);
}

const RFC1918 = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].map((c) => parseCidr(c, 'rfc1918'));

function isRfc1918(cidr: Cidr): boolean {
  return RFC1918.some((range) => cidrContains(range, cidr.network) && cidr.prefix >= range.prefix);
}

// ---------------------------------------------------------------------------
// Field readers

type Raw = Record<string, unknown>;

function section(raw: unknown, name: string, allowedKeys: readonly string[]): Raw {
  const value = (raw as Raw | undefined)?.[name];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${name}: section is missing or is not a mapping`);
  }
  rejectUnknownKeys(value as Raw, name, allowedKeys);
  return value as Raw;
}

// A key the validator does not know is a typo or a retired setting (such as
// CIDRtoTGW): silently ignoring it would deploy something other than intended.
function rejectUnknownKeys(obj: Raw, where: string, allowedKeys: readonly string[]): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.includes(key)) {
      throw new Error(`${where}: unknown key '${key}' (allowed: ${allowedKeys.join(', ')})`);
    }
  }
}

function readString(obj: Raw, field: string): string {
  const value = obj[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field}: must be a non-empty string`);
  }
  return value.trim();
}

function readStringList(obj: Raw, field: string, fallback?: string[]): string[] {
  const value = obj[field];
  if (value === undefined && fallback !== undefined) return fallback;
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string')) {
    throw new Error(`${field}: must be a non-empty list of strings`);
  }
  return (value as string[]).map((v) => v.trim());
}

function readInteger(obj: Raw, field: string): number {
  const value = obj[field];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`${field}: must be an integer`);
  }
  return value;
}

// Amazon-side ASNs (Transit Gateway, Direct Connect gateway) must be private.
const PRIVATE_ASN_RANGES: Array<[number, number]> = [
  [64512, 65534],
  [4200000000, 4294967294],
];

function readAmazonAsn(obj: Raw, field: string): number {
  const asn = readInteger(obj, field);
  if (!PRIVATE_ASN_RANGES.some(([lo, hi]) => asn >= lo && asn <= hi)) {
    throw new Error(`${field}: ${asn} is not a private ASN (64512-65534 or 4200000000-4294967294)`);
  }
  return asn;
}

// ASNs AWS reserves for its own side; a customer gateway cannot use them.
const AWS_RESERVED_ASNS = [7224, 9059, 10124, 17493];

function readCustomerAsn(obj: Raw, field: string): number {
  const asn = readInteger(obj, field);
  if (asn < 1 || asn > 4294967294) {
    throw new Error(`${field}: ${asn} is outside 1-4294967294`);
  }
  if (AWS_RESERVED_ASNS.includes(asn)) {
    throw new Error(`${field}: ${asn} is reserved by AWS (${AWS_RESERVED_ASNS.join(', ')})`);
  }
  return asn;
}

// Transit Gateway CIDR blocks must be /24 or larger.
const TGW_CIDR_MAX_PREFIX = 24;
// Each spoke carves two /26 and two /28 subnets (two AZs) out of its CIDR, which
// needs a /24 or larger; the VPC CIDR itself may not exceed /16.
const SPOKE_CIDR_MIN_PREFIX = 16;
const SPOKE_CIDR_MAX_PREFIX = 24;

const TOP_LEVEL_KEYS = ['AppName', 'ASNNumbers', 'Parameters', 'VPCA', 'VPCB'] as const;
const ASN_KEYS = ['AmazonSideDXGW', 'AmazonSideTGW', 'CustomerSide'] as const;
const PARAMETER_KEYS = ['TGWCIDR', 'DXPrefixes', 'CGWIP', 'OnPremisesCidrs'] as const;
const VPC_KEYS = ['CIDR'] as const;

// ---------------------------------------------------------------------------
// Validation

export const CONFIG_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Builds a Config from parsed YAML, or throws with a message naming the bad field. */
export function validateConfig(raw: unknown): Config {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('configuration file is empty or not a YAML mapping');
  }
  const top = raw as Raw;
  rejectUnknownKeys(top, 'configuration', TOP_LEVEL_KEYS);
  const appName = readString(top, 'AppName');
  if (!/^[A-Za-z0-9-]+$/.test(appName)) {
    throw new Error(`AppName: '${appName}' may only contain letters, digits and '-' (it prefixes CloudFormation export names)`);
  }

  const asn = section(top, 'ASNNumbers', ASN_KEYS);
  const asnNumbers: ASNNumbers = {
    AmazonSideDXGW: readAmazonAsn(asn, 'AmazonSideDXGW'),
    AmazonSideTGW: readAmazonAsn(asn, 'AmazonSideTGW'),
    CustomerSide: readCustomerAsn(asn, 'CustomerSide'),
  };
  const asnValues = Object.values(asnNumbers);
  if (new Set(asnValues).size !== asnValues.length) {
    throw new Error(`ASNNumbers: AmazonSideDXGW, AmazonSideTGW and CustomerSide must be three different ASNs (got ${asnValues.join(', ')})`);
  }

  const params = section(top, 'Parameters', PARAMETER_KEYS);
  const tgwCidr = parseCidr(readString(params, 'TGWCIDR'), 'Parameters.TGWCIDR');
  if (tgwCidr.prefix > TGW_CIDR_MAX_PREFIX) {
    throw new Error(`Parameters.TGWCIDR: '${tgwCidr.text}' is smaller than /${TGW_CIDR_MAX_PREFIX} (Transit Gateway CIDR blocks must be /${TGW_CIDR_MAX_PREFIX} or larger)`);
  }
  const dxPrefixes = readStringList(params, 'DXPrefixes', [tgwCidr.text]).map((c, i) => parseCidr(c, `Parameters.DXPrefixes[${i}]`));
  const cgwIpText = readString(params, 'CGWIP');
  const cgwIp = parseIPv4(cgwIpText, 'Parameters.CGWIP');
  const onPrem = readStringList(params, 'OnPremisesCidrs').map((c, i) => parseCidr(c, `Parameters.OnPremisesCidrs[${i}]`));
  const vpcA = parseCidr(readString(section(top, 'VPCA', VPC_KEYS), 'CIDR'), 'VPCA.CIDR');
  const vpcB = parseCidr(readString(section(top, 'VPCB', VPC_KEYS), 'CIDR'), 'VPCB.CIDR');
  for (const [field, cidr] of [['VPCA.CIDR', vpcA], ['VPCB.CIDR', vpcB]] as Array<[string, Cidr]>) {
    if (cidr.prefix < SPOKE_CIDR_MIN_PREFIX || cidr.prefix > SPOKE_CIDR_MAX_PREFIX) {
      throw new Error(`${field}: '${cidr.text}' must be between /${SPOKE_CIDR_MIN_PREFIX} and /${SPOKE_CIDR_MAX_PREFIX} (two /26 and two /28 subnets are carved from it)`);
    }
  }

  // Every range in this sample is private.
  const named: Array<[string, Cidr]> = [
    ['Parameters.TGWCIDR', tgwCidr],
    ['VPCA.CIDR', vpcA],
    ['VPCB.CIDR', vpcB],
    ...onPrem.map((c, i): [string, Cidr] => [`Parameters.OnPremisesCidrs[${i}]`, c]),
    ...dxPrefixes.map((c, i): [string, Cidr] => [`Parameters.DXPrefixes[${i}]`, c]),
  ];
  for (const [field, cidr] of named) {
    if (!isRfc1918(cidr)) {
      throw new Error(`${field}: '${cidr.text}' is not an RFC 1918 range`);
    }
  }
  if (!RFC1918.some((range) => cidrContains(range, cgwIp))) {
    throw new Error(`Parameters.CGWIP: '${cgwIpText}' is not an RFC 1918 address`);
  }

  // Spokes, TGW CIDR and on-premises ranges are pairwise non-overlapping.
  const disjoint: Array<[string, Cidr]> = [
    ['Parameters.TGWCIDR', tgwCidr],
    ['VPCA.CIDR', vpcA],
    ['VPCB.CIDR', vpcB],
    ...onPrem.map((c, i): [string, Cidr] => [`Parameters.OnPremisesCidrs[${i}]`, c]),
  ];
  for (let i = 0; i < disjoint.length; i++) {
    for (let j = i + 1; j < disjoint.length; j++) {
      if (cidrsOverlap(disjoint[i][1], disjoint[j][1])) {
        throw new Error(`${disjoint[i][0]} '${disjoint[i][1].text}' overlaps ${disjoint[j][0]} '${disjoint[j][1].text}'`);
      }
    }
  }

  // DX prefixes are what AWS announces to on premises over Direct Connect. They
  // must cover the TGW CIDR (the VPN outside addresses, or the tunnels never
  // come up), must not claim on-premises space, and must not announce a spoke
  // (that would be a cleartext path the audit flagged). No duplicates.
  for (const [i, prefix] of dxPrefixes.entries()) {
    const duplicate = dxPrefixes.findIndex((other, j) => j < i && other.network === prefix.network && other.prefix === prefix.prefix);
    if (duplicate !== -1) {
      throw new Error(`Parameters.DXPrefixes[${i}] '${prefix.text}' duplicates Parameters.DXPrefixes[${duplicate}]`);
    }
    for (const [j, range] of onPrem.entries()) {
      if (cidrsOverlap(prefix, range)) {
        throw new Error(`Parameters.DXPrefixes[${i}] '${prefix.text}' overlaps Parameters.OnPremisesCidrs[${j}] '${range.text}'`);
      }
    }
    for (const [field, spoke] of [['VPCA.CIDR', vpcA], ['VPCB.CIDR', vpcB]] as Array<[string, Cidr]>) {
      if (cidrsOverlap(prefix, spoke)) {
        throw new Error(`Parameters.DXPrefixes[${i}] '${prefix.text}' overlaps ${field} '${spoke.text}' (spoke CIDRs are learned over the VPN, never announced over Direct Connect)`);
      }
    }
  }
  if (!dxPrefixes.some((prefix) => prefix.prefix <= tgwCidr.prefix && cidrContains(prefix, tgwCidr.network))) {
    throw new Error(`Parameters.DXPrefixes: no entry covers Parameters.TGWCIDR '${tgwCidr.text}' (the VPN outside addresses must be announced over Direct Connect)`);
  }

  // The customer gateway lives on premises, not in any AWS range, and is a
  // host address (not the network or broadcast address of its range).
  const cgwRange = onPrem.find((range) => cidrContains(range, cgwIp));
  if (cgwRange === undefined) {
    throw new Error(`Parameters.CGWIP: '${cgwIpText}' is not inside any Parameters.OnPremisesCidrs entry`);
  }
  if (cgwRange.prefix <= 30 && (cgwIp === cgwRange.network || cgwIp === broadcastAddress(cgwRange))) {
    throw new Error(`Parameters.CGWIP: '${cgwIpText}' is the ${cgwIp === cgwRange.network ? 'network' : 'broadcast'} address of '${cgwRange.text}', not a host address`);
  }
  for (const [field, cidr] of [['Parameters.TGWCIDR', tgwCidr], ['VPCA.CIDR', vpcA], ['VPCB.CIDR', vpcB]] as Array<[string, Cidr]>) {
    if (cidrContains(cidr, cgwIp)) {
      throw new Error(`Parameters.CGWIP: '${cgwIpText}' is inside ${field} '${cidr.text}'`);
    }
  }

  return {
    AppName: appName,
    ASNNumbers: asnNumbers,
    Parameters: {
      TGWCIDR: tgwCidr.text,
      DXPrefixes: dxPrefixes.map((c) => c.text),
      CGWIP: cgwIpText,
      OnPremisesCidrs: onPrem.map((c) => c.text),
    },
    VPCA: { CIDR: vpcA.text },
    VPCB: { CIDR: vpcB.text },
  };
}

/**
 * Loads and validates config/<name>.yaml. The name is restricted to a safe
 * character set and resolved relative to this file, so `-c config=` can never
 * read outside the config directory or depend on the working directory.
 */
export function loadConfig(name: string): Config {
  if (!CONFIG_NAME_PATTERN.test(name)) {
    throw new Error(`config name '${name}' must match ${CONFIG_NAME_PATTERN} (a file name in the config directory, without .yaml)`);
  }
  const file = path.join(__dirname, '..', 'config', `${name}.yaml`);
  if (!fs.existsSync(file)) {
    throw new Error(`configuration file not found: ${file}`);
  }
  // js-yaml 4: load() uses the safe default schema (no !!js/* tags).
  const raw = yaml.load(fs.readFileSync(file, 'utf8'));
  try {
    return validateConfig(raw);
  } catch (err) {
    throw new Error(`invalid configuration in ${file}: ${(err as Error).message}`);
  }
}
