/** @jsxRuntime classic */
/** @jsx render */
// oxlint-disable-next-line no-unused-vars -- referenced by classic JSX factory above
const render = (component: () => string) => component();
const View = () => "from JSX";

export class PluginFixture {
  render() {
    return <View />;
  }
}
