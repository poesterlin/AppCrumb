#!/usr/bin/perl
# connect-only.pl <port,port,...> <command...>
#
# Runs a command that can open TCP connections to these ports only. For celld, which
# runs the apps' code: code that breaks out of it must not get to the other
# services on the container's loopback (the other node's operator API has no
# login, and in home mode whoever reaches Hamstr is the owner).
#
# Uses Landlock (Linux 6.7 or newer), which needs no privileges and lasts for the
# life of the process and its children. A small seccomp filter closes the ways
# around it (below; appliance/test/users.sh tries them). In Perl because every
# Debian image has it, and shell can't make system calls.
#
# connect-only.pl --check: exits 0 if this kernel can do it.
use strict;
use warnings;
use Config;

my ($create, $add_rule, $restrict) = (444, 445, 446); # the same on every architecture
my ($NET_CONNECT, $RULE_NET_PORT) = (2, 2);
my %arch = (
	x86_64  => { audit => 0xC000003E, socket => 41,  sendto => 44,  sendmsg => 46,  sendmmsg => 307, seccomp => 317, prctl => 157 },
	aarch64 => { audit => 0xC00000B7, socket => 198, sendto => 206, sendmsg => 211, sendmmsg => 269, seccomp => 277, prctl => 167 },
);
my ($cpu) = $Config{archname} =~ /^(x86_64|aarch64)/;
my $sys = $cpu && $arch{$cpu};

my $ports = shift @ARGV // '';
my $abi = $sys ? syscall($create, 0, 0, 1) : -1;
exit($abi >= 4 ? 0 : 1) if $ports eq '--check';
die "connect-only: usage: connect-only.pl PORT,PORT COMMAND...\n" unless $ports =~ /^\d+(,\d+)*$/ && @ARGV;
die "connect-only: this kernel can't limit connections (Landlock ABI $abi)\n" if $abi < 4;

my $attr = pack('QQ', 0, $NET_CONNECT); # filesystem rules: none; network: connect
my $ruleset = syscall($create, $attr, length $attr, 0);
die "connect-only: landlock_create_ruleset: $!\n" if $ruleset < 0;
for my $port (split /,/, $ports) {
	my $rule = pack('QQ', $NET_CONNECT, $port + 0);
	syscall($add_rule, $ruleset, $RULE_NET_PORT, $rule, 0) == 0 or die "connect-only: landlock_add_rule $port: $!\n";
}
syscall($sys->{prctl}, 38, 1, 0, 0, 0) == 0 or die "connect-only: no_new_privs: $!\n";

# What the filter refuses:
#   - stream sockets that are not TCP (Landlock does not see them), other families
#   - TCP Fast Open: a send that connects without connect()
#   - io_uring, which opens sockets out of a filter's sight
#   - system calls of another architecture (32-bit, x32)
my ($LD, $JEQ, $JGE, $JSET, $RET) = (0x20, 0x15, 0x35, 0x45, 0x06);
my ($NR, $ARCH, @ARG) = (0, 4, 16, 24, 32, 40); # offsets in struct seccomp_data
my $FASTOPEN = 0x20000000;
my @filter = assemble(
	[$LD, $ARCH],
	[$JEQ, $sys->{audit}, undef, 'refuse'],
	[$LD, $NR],
	[$JGE, 0x40000000, 'refuse'],
	[$JEQ, 425, 'refuse'], # io_uring_setup
	[$JEQ, $sys->{socket}, 'socket'],
	[$JEQ, $sys->{sendto}, 'flags3'],
	[$JEQ, $sys->{sendmmsg}, 'flags3'],
	[$JEQ, $sys->{sendmsg}, 'flags2', 'allow'],
	'flags2', [$LD, $ARG[2]], [$JSET, $FASTOPEN, 'refuse', 'allow'],
	'flags3', [$LD, $ARG[3]], [$JSET, $FASTOPEN, 'refuse', 'allow'],
	'socket', [$LD, $ARG[0]],
	[$JEQ, 2, 'protocol'],  # AF_INET
	[$JEQ, 10, 'protocol'], # AF_INET6
	[$JEQ, 1, 'allow'],     # AF_UNIX
	[$JEQ, 16, 'allow', 'refuse'], # AF_NETLINK (looking up interfaces)
	'protocol', [$LD, $ARG[2]],
	[$JEQ, 0, 'allow'],     # the default: TCP or UDP
	[$JEQ, 6, 'allow'],     # TCP
	[$JEQ, 17, 'allow', 'refuse'], # UDP
	'allow', [$RET, 0x7fff0000],
	'refuse', [$RET, 0x00050000 | 93], # EPROTONOSUPPORT
);

# [code, value, label if true, label if false] and labels -> [code, true, false, value]
sub assemble {
	my (%at, @code);
	for (@_) { ref $_ ? push @code, $_ : ($at{$_} = @code) }
	return map {
		my ($i, $c) = ($_, $code[$_]);
		[$c->[0], (map { defined $_ ? $at{$_} - $i - 1 : 0 } @$c[2, 3]), $c->[1]];
	} 0 .. $#code;
}

my $code = join '', map { pack('SCCL', @$_) } @filter;
my $program = pack('Sx6P', scalar @filter, $code);
syscall($sys->{seccomp}, 1, 0, $program) == 0 or die "connect-only: seccomp: $!\n";
syscall($restrict, $ruleset, 0) == 0 or die "connect-only: landlock_restrict_self: $!\n";
exec { $ARGV[0] } @ARGV or die "connect-only: $ARGV[0]: $!\n";
