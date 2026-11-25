import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { CONFIG_NAME_PATTERN, loadConfig, validateConfig } from '../lib/build-config';

function sample(): any {
  const file = path.join(__dirname, '..', 'config', 'parameters.yaml');
  return yaml.load(fs.readFileSync(file, 'utf8'));
}

describe('sample configuration', () => {
  test('loads and validates', () => {
    const config = loadConfig('parameters');
    expect(config.AppName).toBe('private-ip-vpn-example');
    expect(config.Parameters.TGWCIDR).toBe('10.255.255.0/24');
    expect(config.Parameters.DXPrefixes).toEqual(['10.255.255.0/24']);
    expect(config.Parameters.OnPremisesCidrs).toEqual(['10.100.0.0/16']);
    expect(config.VPCA.CIDR).toBe('10.0.0.0/24');
    expect(config.VPCB.CIDR).toBe('10.0.1.0/24');
  });

  test('DXPrefixes defaults to the TGW CIDR', () => {
    const raw = sample();
    delete raw.Parameters.DXPrefixes;
    expect(validateConfig(raw).Parameters.DXPrefixes).toEqual(['10.255.255.0/24']);
  });

  test('accepts a DX prefix that is a supernet of the TGW CIDR', () => {
    const raw = sample();
    raw.Parameters.DXPrefixes = ['10.255.0.0/16'];
    expect(validateConfig(raw).Parameters.DXPrefixes).toEqual(['10.255.0.0/16']);
  });

  test('accepts the spoke and TGW size limits', () => {
    const raw = sample();
    raw.Parameters.TGWCIDR = '10.255.0.0/16';
    raw.Parameters.DXPrefixes = ['10.255.0.0/16'];
    raw.VPCA.CIDR = '10.1.0.0/16';
    raw.VPCB.CIDR = '10.2.0.0/24';
    expect(() => validateConfig(raw)).not.toThrow();
  });
});

describe('config name', () => {
  test.each(['parameters', 'my-site_01'])('accepts %s', (name) => {
    expect(CONFIG_NAME_PATTERN.test(name)).toBe(true);
  });

  test.each(['../parameters', 'a/b', 'params.yaml', ' ', 'x;rm'])('rejects %s', (name) => {
    expect(() => loadConfig(name)).toThrow(/must match/);
  });

  test('missing file is reported with its path', () => {
    expect(() => loadConfig('does-not-exist')).toThrow(/configuration file not found: .*config[\\/]does-not-exist\.yaml/);
  });
});

describe('validation rejects', () => {
  function expectRejected(mutate: (raw: any) => void, message: RegExp) {
    const raw = sample();
    mutate(raw);
    expect(() => validateConfig(raw)).toThrow(message);
  }

  test('a malformed CIDR', () => {
    expectRejected((r) => { r.VPCA.CIDR = '10.0.0/24'; }, /VPCA\.CIDR: '10\.0\.0\/24' is not an IPv4 CIDR/);
    expectRejected((r) => { r.VPCA.CIDR = '10.0.0.256/24'; }, /VPCA\.CIDR/);
    expectRejected((r) => { r.VPCA.CIDR = '10.0.0.0/33'; }, /prefix length over 32/);
    expectRejected((r) => { r.VPCA.CIDR = '10.0.0.5/24'; }, /host bits set; use 10\.0\.0\.0\/24/);
  });

  test('a malformed customer gateway IP', () => {
    expectRejected((r) => { r.Parameters.CGWIP = '10.100.0'; }, /Parameters\.CGWIP: '10\.100\.0' is not an IPv4 address/);
    expectRejected((r) => { r.Parameters.CGWIP = '10.100.0.1/32'; }, /not an IPv4 address/);
  });

  test('IPv4 octets with leading zeros', () => {
    expectRejected((r) => { r.Parameters.CGWIP = '010.100.0.1'; }, /CGWIP: '010\.100\.0\.1' is not an IPv4 address .*no leading zeros/);
    expectRejected((r) => { r.VPCA.CIDR = '10.0.00.0/24'; }, /VPCA\.CIDR: '10\.0\.00\.0\/24' is not an IPv4 CIDR/);
  });

  test('a customer gateway IP that is the network or broadcast address of its range', () => {
    expectRejected((r) => { r.Parameters.CGWIP = '10.100.0.0'; }, /CGWIP: '10\.100\.0\.0' is the network address of '10\.100\.0\.0\/16'/);
    expectRejected((r) => { r.Parameters.CGWIP = '10.100.255.255'; }, /CGWIP: '10\.100\.255\.255' is the broadcast address of '10\.100\.0\.0\/16'/);
  });

  test('a Transit Gateway CIDR smaller than /24', () => {
    expectRejected((r) => { r.Parameters.TGWCIDR = '10.255.255.0/25'; r.Parameters.DXPrefixes = ['10.255.255.0/25']; }, /TGWCIDR: '10\.255\.255\.0\/25' is smaller than \/24/);
  });

  test('a spoke CIDR outside /16-/24', () => {
    expectRejected((r) => { r.VPCA.CIDR = '10.0.0.0/25'; }, /VPCA\.CIDR: '10\.0\.0\.0\/25' must be between \/16 and \/24/);
    expectRejected((r) => { r.VPCB.CIDR = '10.2.0.0/15'; }, /VPCB\.CIDR: '10\.2\.0\.0\/15' must be between \/16 and \/24/);
  });

  test('DX prefixes that miss the TGW CIDR, announce a spoke, or repeat', () => {
    expectRejected((r) => { r.Parameters.DXPrefixes = ['10.200.0.0/24']; }, /DXPrefixes: no entry covers Parameters\.TGWCIDR '10\.255\.255\.0\/24'/);
    expectRejected((r) => { r.Parameters.DXPrefixes = ['10.255.255.0/25']; }, /DXPrefixes: no entry covers/);
    expectRejected((r) => { r.Parameters.DXPrefixes = ['10.255.255.0/24', '10.0.0.0/24']; }, /DXPrefixes\[1\] '10\.0\.0\.0\/24' overlaps VPCA\.CIDR/);
    expectRejected((r) => { r.Parameters.DXPrefixes = ['10.0.0.0/8']; }, /DXPrefixes\[0\] '10\.0\.0\.0\/8' overlaps/);
    expectRejected((r) => { r.Parameters.DXPrefixes = ['10.255.255.0/24', '10.255.255.0/24']; }, /DXPrefixes\[1\] '10\.255\.255\.0\/24' duplicates Parameters\.DXPrefixes\[0\]/);
  });

  test('unknown configuration keys, naming the key', () => {
    expectRejected((r) => { r.VPCA.CIDRtoTGW = '0.0.0.0/0'; }, /VPCA: unknown key 'CIDRtoTGW' \(allowed: CIDR\)/);
    expectRejected((r) => { r.Parameters.CGWIp = '10.100.0.1'; }, /Parameters: unknown key 'CGWIp'/);
    expectRejected((r) => { r.ASNNumbers.CustomerSideASN = 65000; }, /ASNNumbers: unknown key 'CustomerSideASN'/);
    expectRejected((r) => { r.Region = 'eu-west-2'; }, /configuration: unknown key 'Region' \(allowed: AppName, ASNNumbers, Parameters, VPCA, VPCB\)/);
  });

  test('AWS-reserved customer ASNs', () => {
    for (const asn of [7224, 9059, 10124, 17493]) {
      expectRejected((r) => { r.ASNNumbers.CustomerSide = asn; }, new RegExp(`CustomerSide: ${asn} is reserved by AWS`));
    }
  });

  test('non-RFC1918 ranges', () => {
    expectRejected((r) => { r.VPCB.CIDR = '203.0.113.0/24'; }, /VPCB\.CIDR: '203\.0\.113\.0\/24' is not an RFC 1918 range/);
    expectRejected((r) => { r.Parameters.TGWCIDR = '10.0.0.0/7'; }, /not an RFC 1918 range/);
    expectRejected((r) => { r.Parameters.OnPremisesCidrs = ['198.51.100.0/24']; r.Parameters.CGWIP = '198.51.100.1'; }, /OnPremisesCidrs\[0\].*not an RFC 1918/);
  });

  test('overlapping spoke, TGW and on-premises CIDRs', () => {
    expectRejected((r) => { r.VPCB.CIDR = '10.0.0.0/24'; }, /VPCA\.CIDR '10\.0\.0\.0\/24' overlaps VPCB\.CIDR '10\.0\.0\.0\/24'/);
    expectRejected((r) => { r.Parameters.TGWCIDR = '10.0.0.0/16'; }, /Parameters\.TGWCIDR '10\.0\.0\.0\/16' overlaps VPCA\.CIDR/);
    expectRejected((r) => { r.Parameters.OnPremisesCidrs = ['10.0.0.0/8']; }, /VPCA\.CIDR.*overlaps Parameters\.OnPremisesCidrs\[0\]|TGWCIDR.*overlaps Parameters\.OnPremisesCidrs\[0\]/);
  });

  test('DX prefixes that claim on-premises space', () => {
    expectRejected((r) => { r.Parameters.DXPrefixes = ['10.0.0.0/8']; }, /DXPrefixes\[0\] '10\.0\.0\.0\/8' overlaps Parameters\.OnPremisesCidrs\[0\]/);
  });

  test('a customer gateway IP outside on premises or inside an AWS range', () => {
    expectRejected((r) => { r.Parameters.CGWIP = '10.200.0.1'; }, /CGWIP: '10\.200\.0\.1' is not inside any Parameters\.OnPremisesCidrs entry/);
    expectRejected((r) => { r.Parameters.CGWIP = '10.0.0.1'; }, /CGWIP: '10\.0\.0\.1' is not inside any/);
    expectRejected((r) => { r.Parameters.CGWIP = '10.255.255.1'; }, /CGWIP/);
  });

  test('bad ASNs', () => {
    expectRejected((r) => { r.ASNNumbers.AmazonSideTGW = 65000.5; }, /AmazonSideTGW: must be an integer/);
    expectRejected((r) => { r.ASNNumbers.AmazonSideTGW = '64532'; }, /AmazonSideTGW: must be an integer/);
    expectRejected((r) => { r.ASNNumbers.AmazonSideTGW = 7224; }, /AmazonSideTGW: 7224 is not a private ASN/);
    expectRejected((r) => { r.ASNNumbers.AmazonSideDXGW = 4294967295; }, /AmazonSideDXGW: 4294967295 is not a private ASN/);
    expectRejected((r) => { r.ASNNumbers.CustomerSide = 0; }, /CustomerSide: 0 is outside 1-4294967294/);
    expectRejected((r) => { r.ASNNumbers.CustomerSide = 64532; }, /must be three different ASNs/);
  });

  test('a bad or missing AppName', () => {
    expectRejected((r) => { r.AppName = 'bad name!'; }, /AppName: 'bad name!' may only contain/);
    expectRejected((r) => { r.AppName = '   '; }, /AppName: must be a non-empty string/);
    expectRejected((r) => { delete r.AppName; }, /AppName: must be a non-empty string/);
  });

  test('missing sections and lists', () => {
    expectRejected((r) => { delete r.VPCB; }, /VPCB: section is missing/);
    expectRejected((r) => { r.Parameters.OnPremisesCidrs = []; }, /OnPremisesCidrs: must be a non-empty list of strings/);
    expectRejected((r) => { r.Parameters.OnPremisesCidrs = '10.100.0.0/16'; }, /OnPremisesCidrs: must be a non-empty list/);
    expect(() => validateConfig(null)).toThrow(/empty or not a YAML mapping/);
  });
});
