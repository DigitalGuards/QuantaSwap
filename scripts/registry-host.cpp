// Execute the compiled registry runtime with one persistent, offline QRVMC host.
// Input is the runtime followed by one timestamp, sender and calldata per call.
// Every call in this test must succeed and produce exactly one registry log.
#include <qrvmc/hex.hpp>
#include <qrvmc/mocked_host.hpp>
#include <algorithm>
#include <iostream>

extern "C" qrvmc_vm* qrvmc_create_qrvmone() noexcept;

int main() {
    qrvmc::VM vm{qrvmc_create_qrvmone()};
    qrvmc::MockedHost host;
    std::string runtime, sender, input;
    if (!vm.is_abi_compatible() || !(std::cin >> runtime)) return 1;
    const auto code = qrvmc::from_hex(runtime).value();
    int64_t timestamp;
    while (std::cin >> timestamp >> sender >> input) {
        qrvmc_message call{};
        call.kind = QRVMC_CALL;
        call.gas = 30'000'000;
        call.sender = qrvmc::from_hex<qrvmc::address>(sender).value();
        std::fill_n(call.recipient.bytes, sizeof(call.recipient.bytes), 0xfe);
        call.code_address = call.recipient;
        const auto data = qrvmc::from_hex(input).value();
        call.input_data = data.data();
        call.input_size = data.size();
        host.tx_context.tx_origin = call.sender;
        host.tx_context.block_timestamp = timestamp;
        host.tx_context.block_number++;
        host.tx_context.block_gas_limit = call.gas;
        host.recorded_logs.clear();
        host.recorded_account_accesses.clear();
        for (auto& [address, account] : host.accounts) {
            account.transient_storage.clear();
            for (auto& [key, slot] : account.storage) {
                slot.original = slot.current;
                slot.access_status = QRVMC_ACCESS_COLD;
            }
        }
        const auto result = vm.execute(host, QRVMC_ZOND, call, code.data(), code.size());
        if (result.status_code != QRVMC_SUCCESS || !host.recorded_calls.empty() ||
            host.recorded_logs.size() != 1) return 2;
        const auto& log = host.recorded_logs.front();
        if (!(log.creator == qrvmc::address(call.recipient))) return 3;
        std::cout << "0x" << qrvmc::hex(log.data);
        for (const auto& topic : log.topics)
            std::cout << " 0x" << qrvmc::hex({topic.bytes, sizeof(topic.bytes)});
        std::cout << '\n';
    }
}
