# Every way to open a stream to 127.0.0.1:PORT that Linux has, for users.sh.
# Prints the ones that got through. perl connect.pl PORT
use strict;
use warnings;
use Socket;
my $to = sockaddr_in($ARGV[0], inet_aton('127.0.0.1'));
my $try = sub {
	my ($name, $protocol, $open) = @_;
	socket(my $s, AF_INET, SOCK_STREAM, $protocol) or return;
	$open->($s) and defined(getpeername $s) and print "$name\n";
};
my $connect = sub { connect($_[0], $to) };
$try->('tcp', 0, $connect);
$try->('mptcp', 262, $connect);
$try->('fast open', 0, sub { send($_[0], "GET / HTTP/1.0\r\n\r\n", 0x20000000, $to) });
